"""Windows meeting-audio capture for the Even G2 meeting assistant.

Captures the microphone AND the system output (so remote Teams/Zoom
participants are transcribed, not just your own voice), mixes them, and
streams 16 kHz mono Int16 PCM to the provider over a WebSocket.

System audio is captured via true WASAPI loopback (PyAudioWPatch), which
taps whatever the default output device is actually playing -- including a
USB/Bluetooth headset -- with no "Stereo Mix" or virtual cable needed. The
previous sounddevice build could not open a WASAPI loopback at all, so the
first real test only ever heard the mic; this fixes that.

Run `python meeting_audio_capture.py --selftest` with a video playing to
verify capture in isolation, before wiring up the full provider/glasses.
"""

import sys
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
import json
import queue
import asyncio
import argparse
import urllib.parse
import urllib.request

import threading
import time

import numpy as np

# The device libraries are Windows-only. Importing them lazily-tolerant keeps
# the pure signal code (mixer, resampler, endpoint diffing) importable by the
# unit tests on any machine; main() still fails loudly if they are missing.
try:
    import pyaudiowpatch as pyaudio
except Exception:  # pragma: no cover - exercised only off Windows
    pyaudio = None
try:
    import websockets
except Exception:  # pragma: no cover
    websockets = None

TARGET_RATE = 16000      # what the provider's STT expects
CHANNELS = 1
BLOCK_SIZE = 1024        # mixed frames per chunk, at TARGET_RATE
BLOCK_SECONDS = BLOCK_SIZE / TARGET_RATE
# A loopback lane may run ahead of the mic clock (different device, different
# crystal) or keep producing while the mic is missing. Bound its backlog so
# latency cannot grow without limit; the excess is counted, never hidden.
MAX_LANE_BACKLOG = TARGET_RATE // 2   # 0.5 s per lane
# The mic paces the output, so its backlog only grows while the sender is held
# up (the provider busy, the socket full). 0.5 s threw audio away on every such
# hold-up; 10 s rides out a stall and is sent as soon as the socket drains.
MAX_MIC_BACKLOG = TARGET_RATE * 10
# A device change must still be true on the next check (~3 s later) before we
# restart. A Bluetooth headset switching A2DP -> Hands-Free takes a few seconds
# and passes through states where endpoints are half-registered; restarting in
# the middle of that opened a list of devices that no longer existed.
DEVICE_CHANGE_CONFIRMATIONS = 2
STARTUP_SETTLE_ATTEMPTS = 3
STARTUP_SETTLE_DELAY_S = 1.5


class _Lane:
    """One source's FIFO of 16 kHz mono float32 samples."""

    __slots__ = ("buf", "dropped", "blocks", "last_block_at")

    def __init__(self):
        self.buf = np.zeros(0, dtype=np.float32)
        self.dropped = 0
        self.blocks = 0
        self.last_block_at = 0.0

    def push(self, samples, now, cap=MAX_LANE_BACKLOG):
        self.buf = np.concatenate([self.buf, samples]) if self.buf.size else samples.copy()
        if self.buf.size > cap:
            excess = self.buf.size - cap
            self.dropped += excess
            self.buf = self.buf[excess:]
        self.blocks += 1
        self.last_block_at = now

    def take(self, n):
        """Up to n samples in arrival order, zero-padded to exactly n."""
        out = np.zeros(n, dtype=np.float32)
        k = min(n, self.buf.size)
        if k:
            out[:k] = self.buf[:k]
            self.buf = self.buf[k:]
        return out


class AudioMixer:
    """Mic lane plus one lane PER loopback endpoint, mixed into 16 kHz mono
    Int16 PCM.

    Every lane is consumed IN ORDER. The previous mixer pushed every loopback
    endpoint into one shared queue and, per output block, summed up to 16
    queued blocks on top of each other. Two consecutive blocks from the same
    endpoint (normal callback jitter) were therefore superimposed into one
    64 ms slot: remote speech was smeared and its time lost, while the mic,
    which paces the mixer, never was. Different endpoints are still summed —
    they are different sounds at the same instant; the same endpoint is
    concatenated — it is one sound over time.
    """

    def __init__(self, block_size=BLOCK_SIZE, clock=time.monotonic):
        self.block_size = block_size
        self.clock = clock
        self.created_at = clock()
        self.lock = threading.Lock()
        self.mic = _Lane()
        self.loops = {}
        self.mic_ready = threading.Event()
        self.mic_peak = 0.0
        self.loop_peak = 0.0
        self.loop_blocks_mixed = 0
        self.voice = VoiceActivity()

    def push_mic(self, data):
        samples = np.asarray(data, dtype=np.float32).reshape(-1)
        with self.lock:
            if samples.size:
                self.mic_peak = max(self.mic_peak * 0.95, float(np.abs(samples).max()))
            self.mic.push(samples, self.clock(), MAX_MIC_BACKLOG)
            if self.mic.buf.size >= self.block_size:
                self.mic_ready.set()

    def push_loopback(self, data, key=0):
        samples = np.asarray(data, dtype=np.float32).reshape(-1)
        with self.lock:
            if samples.size:
                self.loop_peak = max(self.loop_peak * 0.95, float(np.abs(samples).max()))
            lane = self.loops.get(key)
            if lane is None:
                lane = self.loops[key] = _Lane()
            # Bounded RELATIVE to the mic: during a sender stall both lanes grow
            # together and stay aligned; only real clock drift (a loopback
            # running ahead of the mic) is trimmed, at 0.5 s.
            lane.push(samples, self.clock(), self.mic.buf.size + MAX_LANE_BACKLOG)
            self.loop_blocks_mixed += 1

    def loop_seconds_since_block(self):
        """Seconds since any loopback lane delivered a block — or, if none has
        yet, since this mixer was created. The second case is the one that
        matters: after a device-change restart the new process may never get a
        single loopback block, and "no block yet" must still read as silence
        that grows, not as "unknown" forever."""
        with self.lock:
            last = max((lane.last_block_at for lane in self.loops.values()), default=0.0)
        return max(0.0, self.clock() - (last or self.created_at))

    def reset(self):
        """Drop every lane. Used between startup settle attempts so audio from
        streams that were closed never reaches the output."""
        with self.lock:
            self.mic = _Lane()
            self.loops = {}
            self.mic_ready.clear()
            self.loop_blocks_mixed = 0
            self.created_at = self.clock()

    def loop_has_blocks(self):
        with self.lock:
            return any(lane.blocks for lane in self.loops.values())

    def loop_samples_dropped(self):
        with self.lock:
            return sum(lane.dropped for lane in self.loops.values())

    def mic_samples_dropped(self):
        with self.lock:
            return self.mic.dropped

    def drop_backlog(self):
        """Discard queued audio but keep the counters (recording just started)."""
        with self.lock:
            self.mic.buf = np.zeros(0, dtype=np.float32)
            for lane in self.loops.values():
                lane.buf = np.zeros(0, dtype=np.float32)
            self.mic_ready.clear()

    def get_mixed_chunk(self, wait=BLOCK_SECONDS * 1.5):
        # The mic paces the output. Without a mic block in time we still emit a
        # block, so a missing/stalled mic can never stall the loopback lanes.
        self.mic_ready.wait(timeout=wait)
        with self.lock:
            # Peaks decay on the OUTPUT clock. They used to decay only when a
            # block arrived, so a lane that died froze its last peak forever
            # (2026-09-28: loop_peak=0.0131 for two hours with no blocks) and
            # the provider's "Teams audio is not reaching the loopback"
            # warning read that frozen number as "receiving".
            self.mic_peak *= 0.95
            self.loop_peak *= 0.95
            mic = self.mic.take(self.block_size)
            loop = np.zeros(self.block_size, dtype=np.float32)
            for lane in self.loops.values():
                loop += lane.take(self.block_size)
            self.voice.feed(mic, loop)
            mixed = mic + loop
            if self.mic.buf.size < self.block_size:
                self.mic_ready.clear()
        mixed = np.clip(mixed, -1.0, 1.0)
        return (mixed * 32767).astype(np.int16).tobytes()


class VoiceActivity:
    """Is the user talking, and is the other side talking?

    The mix sent to the transcriber no longer says whose voice is whose, so the
    answer on screen used to be swapped while the user was still saying it. The
    two lanes are still apart in the mixer; this watches their levels there.

    With loudspeakers the microphone hears the call too. That is caught by
    comparing the two envelopes: a microphone that rises and falls together
    with the call is hearing the call. While that is so, and until the call has
    been heard at all (everybody in one room), the result is not `reliable` and
    the provider falls back to time and pauses.
    """

    WINDOW = 47                # ~3 s of 64 ms blocks
    FLOOR = 0.004              # RMS below this is never speech
    ABOVE_NOISE = 3.0
    ON_BLOCKS, ON_OF = 2, 4    # ~130 ms of voice inside ~260 ms
    HANGOVER = 9               # ~580 ms: syllable gaps are not silence
    MAX_LAG = 6                # speaker -> air -> microphone, up to ~380 ms
    ECHO_AT, ECHO_OFF = 0.6, 0.35

    def __init__(self):
        self.mic_env = []
        self.loop_env = []
        self.noise = {"mic": self.FLOOR, "loop": self.FLOOR}
        self.recent = {"mic": [], "loop": []}
        self.hold = {"mic": 0, "loop": 0}
        self.echo = False
        self.loop_heard = False

    def _active(self, lane, level):
        noise = self.noise[lane]
        # Follows a quieter room at once and a noisier one slowly, so speech
        # itself is not learned as background.
        self.noise[lane] = level if level < noise else noise + (level - noise) * 0.002
        loud = level > max(self.FLOOR, self.noise[lane] * self.ABOVE_NOISE)
        recent = (self.recent[lane] + [loud])[-self.ON_OF:]
        self.recent[lane] = recent
        if sum(recent) >= self.ON_BLOCKS:
            self.hold[lane] = self.HANGOVER
        elif self.hold[lane]:
            self.hold[lane] -= 1
        return self.hold[lane] > 0

    def _echo_score(self):
        mic, loop = np.array(self.mic_env), np.array(self.loop_env)
        best = 0.0
        for lag in range(self.MAX_LAG + 1):
            a, b = mic[lag:], loop[:loop.size - lag]
            if a.size < 20 or a.std() < 1e-5 or b.std() < 1e-5:
                continue
            best = max(best, float(np.corrcoef(a, b)[0, 1]))
        return best

    def feed(self, mic, loop):
        mic_level = float(np.sqrt(np.mean(np.square(mic)))) if len(mic) else 0.0
        loop_level = float(np.sqrt(np.mean(np.square(loop)))) if len(loop) else 0.0
        self.mic_env = (self.mic_env + [mic_level])[-self.WINDOW:]
        self.loop_env = (self.loop_env + [loop_level])[-self.WINDOW:]
        mic_on = self._active("mic", mic_level)
        loop_on = self._active("loop", loop_level)
        self.loop_heard = self.loop_heard or loop_on
        if mic_on and loop_on:
            score = self._echo_score()
            self.echo = score >= (self.ECHO_OFF if self.echo else self.ECHO_AT)
        elif loop_on:
            self.echo = False  # the call plays and the microphone hears nothing
        self.state = {
            "self": bool(mic_on and not (loop_on and self.echo)),
            "other": bool(loop_on),
            "reliable": bool(self.loop_heard and not self.echo),
        }
        return self.state

    state = {"self": False, "other": False, "reliable": False}


mixer = AudioMixer()


def resample_to_16k(arr, rate):
    """Mono float32 samples at `rate` -> 16 kHz.

    Integer ratios (48 kHz, 32 kHz) average each group of samples: a cheap
    anti-alias filter, where the old `arr[::n]` folded everything above 8 kHz
    into the speech band. Anything else — 44.1 kHz, and above all a Bluetooth
    Hands-Free endpoint at 8 kHz — is interpolated to the true 16 kHz grid.
    The old integer rule turned 8 kHz into `round(0.5) == 0 -> 1`, i.e. sent
    8 kHz audio labelled as 16 kHz: double speed, unintelligible.
    """
    rate = int(rate or TARGET_RATE)
    if rate == TARGET_RATE or arr.size == 0:
        return arr
    if rate > TARGET_RATE and rate % TARGET_RATE == 0:
        factor = rate // TARGET_RATE
        usable = arr.size - (arr.size % factor)
        return arr[:usable].reshape(-1, factor).mean(axis=1)
    out_len = int(round(arr.size * TARGET_RATE / rate))
    if out_len <= 0:
        return np.zeros(0, dtype=np.float32)
    src = np.arange(arr.size, dtype=np.float64)
    dst = np.linspace(0, arr.size - 1, out_len)
    return np.interp(dst, src, arr).astype(np.float32)


def int16_bytes_to_mono16k(raw, channels, rate):
    """Convert a callback's interleaved Int16 bytes to a (N,1) float32 block
    at 16 kHz mono: normalize, downmix to mono, resample."""
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        usable = arr.size - (arr.size % channels)
        arr = arr[:usable].reshape(-1, channels).mean(axis=1)
    return resample_to_16k(arr, rate).reshape(-1, 1)


def frames_per_buffer_for(rate):
    """Callback size at `rate` that yields about one BLOCK_SIZE block at 16 kHz."""
    return max(64, int(round(BLOCK_SIZE * int(rate or TARGET_RATE) / TARGET_RATE)))


def endpoint_change(opened_names, known_names, active_names, verifiable_names=None):
    """Compare the render endpoints Windows reports active now with what this
    process started with.

    Returns (appeared, vanished) name sets:
      appeared = active now, but unknown at startup  -> worth reopening for
      vanished = opened at startup, but gone now     -> its lane is dead
    `known_names` is everything seen at startup, INCLUDING endpoints that
    failed to open, so an endpoint that simply cannot be looped back never
    looks "new" and never causes a restart loop. Names may be PyAudio loopback
    names ("X [Loopback]") or pycaw friendly names ("X").
    A Bluetooth headset switching to Hands-Free makes "Headset (... Hands-Free)"
    APPEAR while the default output may stay unchanged, so watching only the
    default output misses exactly the endpoint Teams is playing into.
    """
    opened = {strip_loopback_suffix(n) for n in opened_names or []}
    known = {strip_loopback_suffix(n) for n in known_names or []} | opened
    active = {strip_loopback_suffix(n) for n in active_names or []}
    # Only an opened endpoint whose name pycaw ALSO reported at startup can be
    # judged "vanished". If the two libraries ever name one device differently,
    # it would otherwise look gone on every check and restart us forever.
    watchable = opened if verifiable_names is None else opened & {strip_loopback_suffix(n) for n in verifiable_names}
    return active - known, watchable - active


def strip_loopback_suffix(name):
    name = str(name or "")
    suffix = " [Loopback]"
    return name[: -len(suffix)] if name.endswith(suffix) else name


def output_already_captured(output_name, opened_names):
    """Is this output one of the loopbacks already open? PortAudio and Windows
    can disagree on truncation, so either name may be a prefix of the other."""
    want = strip_loopback_suffix(output_name).strip().lower()
    if not want:
        return False
    for name in opened_names or []:
        have = strip_loopback_suffix(name).strip().lower()
        if have and (have == want or have.startswith(want) or want.startswith(have)):
            return True
    return False


class ChangeConfirmer:
    """A change must be observed on N consecutive checks before it counts."""

    def __init__(self, needed=DEVICE_CHANGE_CONFIRMATIONS):
        self.needed = max(1, int(needed))
        self.last = None
        self.count = 0

    def observe(self, signature):
        """signature: a hashable description of the change, or None if none."""
        if signature is None:
            self.last, self.count = None, 0
            return False
        if signature == self.last:
            self.count += 1
        else:
            self.last, self.count = signature, 1
        return self.count >= self.needed


def find_default_output_loopback(p):
    """Return the loopback device info for the current default output, or the
    first available loopback device, or None."""
    try:
        wasapi = p.get_host_api_info_by_type(pyaudio.paWASAPI)
        default_out = p.get_device_info_by_index(wasapi["defaultOutputDevice"])
        for d in p.get_loopback_device_info_generator():
            if default_out["name"] in d["name"]:
                return d
    except Exception:
        pass
    try:
        return next(p.get_loopback_device_info_generator())
    except StopIteration:
        return None
    except Exception:
        return None


def list_loopback_devices(p):
    try:
        return list(p.get_loopback_device_info_generator())
    except Exception:
        return []


def ordered_loopback_devices(p, preferred=None):
    devices = list_loopback_devices(p)
    ordered = []
    if preferred is not None:
        ordered.append(preferred)
    default_loop = find_default_output_loopback(p)
    if default_loop is not None:
        ordered.append(default_loop)
    ordered.extend(devices)

    deduped = []
    seen = set()
    for device in ordered:
        idx = device.get("index")
        if idx in seen:
            continue
        seen.add(idx)
        deduped.append(device)
    return deduped


def find_default_input(p, override_idx):
    if override_idx is not None:
        return p.get_device_info_by_index(override_idx)
    try:
        wasapi = p.get_host_api_info_by_type(pyaudio.paWASAPI)
        idx = wasapi.get("defaultInputDevice", -1)
        if idx is not None and idx >= 0:
            return p.get_device_info_by_index(idx)
    except Exception:
        pass
    for i in range(p.get_device_count()):
        info = p.get_device_info_by_index(i)
        if info["maxInputChannels"] > 0:
            return info
    return None


def open_loopback_stream(p, loop_info, on_loop):
    if loop_info is None:
        return None

    loop_rate = int(loop_info["defaultSampleRate"])
    key = loop_info.get("index")
    max_channels = int(loop_info.get("maxInputChannels") or 0)
    channel_candidates = []
    if max_channels > 0:
        channel_candidates.append(max_channels)
    for candidate in (2, 1):
        if candidate not in channel_candidates:
            channel_candidates.append(candidate)

    last_error = None
    for loop_ch in channel_candidates:
        try:
            return p.open(
                format=pyaudio.paInt16, channels=loop_ch, rate=loop_rate, input=True,
                input_device_index=loop_info["index"], frames_per_buffer=frames_per_buffer_for(loop_rate),
                stream_callback=lambda raw, n, t, s, ch=loop_ch: (on_loop(int16_bytes_to_mono16k(raw, ch, loop_rate), key), pyaudio.paContinue),
            )
        except Exception as e:
            last_error = e
            print(f"Loopback {loop_info['name']} falhou com {loop_ch} canal(is): {e}")

    print(f"Nao foi possivel abrir o loopback do sistema ({last_error}). Capturando apenas o microfone.")
    return None


def open_streams(p, mic_info, loop_infos, on_mic, on_loop):
    """Open mic + one or more loopback callback streams.

    Returns (mic_stream, loop_streams); either side may be empty if it could not
    open. Opening all loopbacks is intentional: Meet/Teams/Chrome may play
    through a headset or monitor that is not the current WASAPI default.
    """
    mic_stream = None
    loop_streams = []

    if mic_info is not None:
        mic_rate = int(mic_info["defaultSampleRate"])
        mic_ch = 1
        try:
            mic_stream = p.open(
                format=pyaudio.paInt16, channels=mic_ch, rate=mic_rate, input=True,
                input_device_index=mic_info["index"], frames_per_buffer=frames_per_buffer_for(mic_rate),
                stream_callback=lambda raw, n, t, s: (on_mic(int16_bytes_to_mono16k(raw, mic_ch, mic_rate)), pyaudio.paContinue),
            )
        except Exception as e:
            print(f"Nao foi possivel abrir o microfone ({e}).")

    opened = []
    failed = []
    for loop_info in loop_infos or []:
        loop_stream = open_loopback_stream(p, loop_info, on_loop)
        if loop_stream is not None:
            loop_streams.append(loop_stream)
            opened.append(loop_info)
        else:
            failed.append(loop_info)

    if not loop_streams:
        fallback_loop = find_default_output_loopback(p)
        if fallback_loop is not None:
            print(f"Tentando loopback padrao: {fallback_loop['name']} [{fallback_loop['index']}]")
            loop_stream = open_loopback_stream(p, fallback_loop, on_loop)
            if loop_stream is not None:
                loop_streams.append(loop_stream)
                opened.append(fallback_loop)

    return mic_stream, loop_streams, opened, failed


def close_streams(streams):
    for s in streams:
        if s is None:
            continue
        try:
            s.stop_stream()
            s.close()
        except Exception:
            pass


def active_render_endpoints():
    """Friendly names of the render endpoints Windows reports ACTIVE right now,
    or None when that cannot be determined (never guess a change from None).

    PortAudio's device list is frozen when PyAudio initialises; this asks the
    OS directly, so an endpoint registered after we started (a headset that
    just switched to Hands-Free) is visible here and not in PyAudio."""
    try:
        import comtypes
        from pycaw.pycaw import AudioUtilities
        from pycaw.constants import EDataFlow, DEVICE_STATE
        try:
            comtypes.CoInitialize()
        except Exception:
            pass
        devices = AudioUtilities.GetAllDevices(
            data_flow=EDataFlow.eRender.value, device_state=DEVICE_STATE.ACTIVE.value)
        return frozenset(d.FriendlyName for d in devices if d.FriendlyName)
    except Exception:
        return None

def default_output_name(p=None):
    """Current default output device name, or None."""
    try:
        import comtypes
        from pycaw.pycaw import AudioUtilities
        try:
            comtypes.CoInitialize()
        except Exception:
            pass
        speakers = AudioUtilities.GetSpeakers()
        if speakers:
            return speakers.FriendlyName
    except Exception:
        pass
    return None


def is_hfp_device(name):
    """Check if the device name indicates a Bluetooth Hands-Free HFP/HSP profile."""
    if not name:
        return False
    name_lower = name.lower()
    return "hands-free" in name_lower or "handsfree" in name_lower


def default_input_name(p=None):
    """Current default input device name, or None."""
    try:
        import comtypes
        from pycaw.pycaw import AudioUtilities
        try:
            comtypes.CoInitialize()
        except Exception:
            pass
        microphone = AudioUtilities.GetMicrophone()
        if microphone:
            device_id = microphone.GetId()
            import winreg
            reg_path = r"SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI"
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, reg_path)
            sub_key = winreg.OpenKey(key, device_id)
            friendly_name, _ = winreg.QueryValueEx(sub_key, "FriendlyName")
            return friendly_name
    except Exception:
        pass
    return None


# Apps whose audio session means "a call is on". Browsers are not here: they
# also play videos, so a browser session says nothing about a call by itself.
CALL_APPS = {
    "ms-teams.exe", "teams.exe", "msteams.exe", "zoom.exe", "cpthost.exe",
    "webex.exe", "ciscocollabhost.exe", "webexmta.exe", "atmgr.exe",
    "slack.exe", "discord.exe", "skype.exe", "lync.exe", "whatsapp.exe",
}


def call_sessions_from(rows):
    """rows: [(endpoint_name, process_name, state)] with state 1 = active.
    Returns {"active": bool, "apps": [...], "endpoints": [...]} for call apps."""
    apps, endpoints = set(), set()
    for endpoint, process, state in rows or []:
        if state == 1 and str(process or "").lower() in CALL_APPS:
            apps.add(str(process).lower())
            endpoints.add(strip_loopback_suffix(endpoint))
    return {"active": bool(apps), "apps": sorted(apps), "endpoints": sorted(endpoints)}


def audio_session_rows():
    """Every audio session on every active render endpoint, as
    [(endpoint_name, process_name, state)], or None when Windows cannot be
    asked. Reading this tells "a call is playing on the Hands-Free headset"
    apart from "the call has ended" — the loopback lane alone cannot."""
    try:
        import comtypes
        from comtypes import CLSCTX_ALL
        from pycaw.pycaw import AudioUtilities, IAudioSessionManager2, IAudioSessionControl2
        from pycaw.constants import EDataFlow, DEVICE_STATE
        try:
            comtypes.CoInitialize()
        except Exception:
            pass
        try:
            import psutil
        except Exception:
            psutil = None
        rows = []
        devices = AudioUtilities.GetAllDevices(
            data_flow=EDataFlow.eRender.value, device_state=DEVICE_STATE.ACTIVE.value)
        for device in devices:
            try:
                manager = device._dev.Activate(IAudioSessionManager2._iid_, CLSCTX_ALL, None).QueryInterface(IAudioSessionManager2)
                sessions = manager.GetSessionEnumerator()
                for index in range(sessions.GetCount()):
                    control = sessions.GetSession(index).QueryInterface(IAudioSessionControl2)
                    pid = control.GetProcessId()
                    name = ""
                    if pid and psutil is not None:
                        try:
                            name = psutil.Process(pid).name()
                        except Exception:
                            name = ""
                    rows.append((device.FriendlyName or "", name, int(control.GetState())))
            except Exception:
                continue
        return rows
    except Exception:
        return None


def status_url_for_audio_ws(url):
    parsed = urllib.parse.urlparse(url)
    scheme = "https" if parsed.scheme == "wss" else "http"
    return urllib.parse.urlunparse((scheme, parsed.netloc, "/v1/meeting/status", "", "", ""))


def fetch_provider_recording(status_url):
    try:
        with urllib.request.urlopen(status_url, timeout=1.0) as response:
            payload = json.loads(response.read().decode("utf-8"))
            return bool(payload.get("recording"))
    except Exception:
        return None


async def send_audio(url, p=None, initial_output=None, initial_input=None, opened_loopbacks=None, known_endpoints=None,
                     verifiable_endpoints=None, failed_loopbacks=None):
    recording = False
    sent = 0
    ticks = 0
    status_url = status_url_for_audio_ws(url)
    opened_names = [d["name"] for d in (opened_loopbacks or [])]
    known_names = set(known_endpoints or []) | set(opened_names)
    failed_names = [strip_loopback_suffix(d["name"]) for d in (failed_loopbacks or [])]
    call_state = None  # refreshed by the device watch, sent with the telemetry
    device_confirm = ChangeConfirmer()
    while True:
        try:
            print(f"Conectando ao provedor WebSocket em {url}...")
            async with websockets.connect(url) as ws:
                print("Conectado! Aguardando comando de início (Dashboard ou óculos)...")

                async def receive_commands():
                    nonlocal recording
                    async for message in ws:
                        if isinstance(message, bytes):
                            message = message.decode("utf-8", errors="ignore")
                        if not isinstance(message, str):
                            continue
                        try:
                            cmd = json.loads(message).get("command", "")
                            if cmd == "start":
                                recording = True
                                print("\n🔴 GRAVAÇÃO INICIADA — transmitindo áudio (mic + sistema)...")
                            elif cmd == "stop":
                                recording = False
                                print("\n⏹ GRAVAÇÃO PARADA — aguardando próximo comando...")
                        except json.JSONDecodeError:
                            pass

                receiver = asyncio.create_task(receive_commands())
                send_lock = asyncio.Lock()

                async def send_locked(payload):
                    async with send_lock:
                        await ws.send(payload)

                # Everything slow lives in this task, OFF the audio path.
                # 2026-10-14: the status poll, the telemetry and the device
                # watch ran inside the loop that sends audio. Each one that took
                # longer than the mic lane's backlog threw audio away — the
                # provider's status call alone took 3.7 s while it was busy — and
                # meetings from 2026-09-30 on reached the provider with only
                # 53-79% of their audio (100% before). The pump below now only
                # mixes and sends; nothing here can delay it.
                async def watch():
                    nonlocal recording, call_state
                    step = 0
                    while True:
                        await asyncio.sleep(BLOCK_SECONDS * 10)  # ~0.64 s
                        step += 1
                        # Fallback sync: if a WebSocket command is missed, the
                        # provider status remains authoritative. This keeps
                        # YouTube/Meet loopback from looking alive in telemetry
                        # while sending zero PCM frames.
                        if step % 2 == 0:
                            desired = await asyncio.to_thread(fetch_provider_recording, status_url)
                            if desired is not None and desired != recording:
                                recording = desired
                                print(
                                    "\n🔴 GRAVAÇÃO SINCRONIZADA — transmitindo áudio (mic + sistema)..."
                                    if recording else
                                    "\n⏹ GRAVAÇÃO SINCRONIZADA — aguardando próximo comando...",
                                    flush=True,
                                )
                        # Heartbeat (~every 6 s) so the supervisor log shows liveness.
                        if step % 10 == 0:
                            print(
                                f"[heartbeat] vivo | gravando={'SIM' if recording else 'nao'} | "
                                f"chunks enviados={sent} | mic_peak={mixer.mic_peak:.4f} | loop_peak={mixer.loop_peak:.4f} "
                                f"| loop_blocks={mixer.loop_blocks_mixed} | descartado_mic={mixer.mic_samples_dropped() / TARGET_RATE:.1f}s",
                                flush=True,
                            )
                            try:
                                cur_out = initial_output
                                if p is not None:
                                    try:
                                        cur_out = await asyncio.to_thread(default_output_name, p)
                                    except Exception:
                                        pass
                                loopback_hfp = is_hfp_device(cur_out)

                                since = mixer.loop_seconds_since_block()
                                await send_locked(json.dumps({
                                    "type": "pc_audio_state",
                                    "recording": recording,
                                    "micPeak": mixer.mic_peak,
                                    "loopPeak": mixer.loop_peak,
                                    "loopBlocksMixed": mixer.loop_blocks_mixed,
                                    "loopbackHfp": loopback_hfp,
                                    # Which system-audio endpoints are actually
                                    # open, and how long since any of them
                                    # delivered a block. Without these, "the
                                    # loopback died" and "the remote side is
                                    # quiet" were indistinguishable upstream.
                                    "loopEndpoints": [strip_loopback_suffix(n) for n in opened_names],
                                    "loopMsSinceBlock": None if since is None else int(since * 1000),
                                    "loopHasBlocks": mixer.loop_has_blocks(),
                                    # Active endpoints that could not be looped back:
                                    # if Teams plays into one of these, nothing
                                    # here can hear it, and the report must say so.
                                    "loopFailedEndpoints": failed_names,
                                    # Which call app is playing, on which endpoint,
                                    # and whether that endpoint is one we capture.
                                    "callAudio": None if call_state is None else {
                                        **call_state,
                                        "uncaptured": sorted(set(call_state["endpoints"]) - {strip_loopback_suffix(n) for n in opened_names}),
                                    },
                                    "loopSamplesDropped": mixer.loop_samples_dropped(),
                                    "micSamplesDropped": mixer.mic_samples_dropped(),
                                }))
                            except Exception:
                                pass
                        # Device watch (~every 3s). Exit so the supervisor
                        # restarts us and re-picks devices when:
                        #  - the default output or input changed, or
                        #  - a render endpoint APPEARED that we are not
                        #    capturing, or one we capture VANISHED.
                        # The second rule is the one that was missing: a
                        # Bluetooth headset switching to Hands-Free for a Teams
                        # call registers "Headset (... Hands-Free)" — where
                        # Teams now plays the remote participants — while the
                        # default output settles on the laptop speakers and
                        # never changes again. On 2026-09-28 that left the
                        # system-audio lane with no blocks for 2 h of a meeting.
                        # Every change must survive one more check (~3 s) so a
                        # profile switch in flight is not captured half-done.
                        if p is not None and step % 3 == 0:
                            rows = await asyncio.to_thread(audio_session_rows)
                            if rows is not None:
                                call_state = call_sessions_from(rows)
                            change = None
                            if initial_output is not None:
                                cur_out = await asyncio.to_thread(default_output_name, p)
                                # Every active output is already looped back, so a
                                # switch between two of them (headphones <->
                                # speakers) loses nothing. Restarting for it cost
                                # 7-13 s of audio and a provider switch each time
                                # (three times in the last 4 minutes of 2026-10-14).
                                if cur_out and cur_out != initial_output and not output_already_captured(cur_out, opened_names):
                                    change = ("output", cur_out)
                            if change is None and initial_input is not None:
                                cur_in = await asyncio.to_thread(default_input_name, p)
                                if cur_in and cur_in != initial_input:
                                    change = ("input", cur_in)
                            if change is None:
                                active = await asyncio.to_thread(active_render_endpoints)
                                if active is not None:
                                    appeared, vanished = endpoint_change(opened_names, known_names, active, verifiable_endpoints)
                                    if appeared or vanished:
                                        change = ("endpoints", frozenset(appeared), frozenset(vanished))
                            if device_confirm.observe(change):
                                # Tell the provider WHY before exiting, so the
                                # Pipeline can show it (it used to live only in
                                # this process's log file).
                                try:
                                    note = {"type": "pc_audio_device_change", "kind": change[0]}
                                    if change[0] == "output":
                                        note.update({"from": initial_output, "to": change[1]})
                                    elif change[0] == "input":
                                        note.update({"from": initial_input, "to": change[1]})
                                    else:
                                        note.update({"appeared": sorted(change[1]), "vanished": sorted(change[2])})
                                    await send_locked(json.dumps(note))
                                except Exception:
                                    pass
                                if change[0] == "output":
                                    print(f"[device] saída padrão mudou de '{initial_output}' para '{change[1]}'. "
                                          f"Saindo para o supervisor re-selecionar o loopback.", flush=True)
                                elif change[0] == "input":
                                    print(f"[device] microfone padrão mudou de '{initial_input}' para '{change[1]}'. "
                                          f"Saindo para o supervisor re-selecionar o microfone.", flush=True)
                                else:
                                    print(f"[device] endpoints de saída mudaram: novos={sorted(change[1])} "
                                          f"sumiram={sorted(change[2])}. Saindo para o supervisor reabrir os loopbacks.",
                                          flush=True)
                                return "device_change"

                # Who is talking right now, on change and at least once a second.
                # Its own task: the pump must never wait for it.
                async def report_voice():
                    last, last_at = None, 0.0
                    while True:
                        await asyncio.sleep(0.2)
                        if not recording:
                            last = None
                            continue
                        state = dict(mixer.voice.state)
                        if state != last or time.monotonic() - last_at >= 1.0:
                            last, last_at = state, time.monotonic()
                            await send_locked(json.dumps({"type": "voice_activity", **state}))

                watcher = asyncio.create_task(watch())
                voice_reporter = asyncio.create_task(report_voice())
                was_recording = False
                try:
                    # The audio pump: mix and send, nothing else. While stopped
                    # it still consumes at the mic's own pace (get_mixed_chunk
                    # waits for the mic), so no backlog builds up; a backlog
                    # that did is dropped when recording starts, so the meeting
                    # never opens with audio from before it began.
                    while not watcher.done() and not receiver.done():
                        pcm_bytes = await asyncio.to_thread(mixer.get_mixed_chunk)
                        if recording:
                            if not was_recording:
                                was_recording = True
                                mixer.drop_backlog()
                                continue
                            await send_locked(pcm_bytes)
                            sent += 1
                        else:
                            was_recording = False
                        ticks += 1
                    for task in (watcher, receiver):
                        if task.done() and not task.cancelled() and task.exception() is not None:
                            raise task.exception()
                    if receiver.done():
                        raise websockets.ConnectionClosed(None, None)
                    return  # a device change: the supervisor restarts us
                except asyncio.CancelledError:
                    break
                finally:
                    # Never leave a watcher or receiver running against a
                    # closed socket across a reconnect.
                    for task in (watcher, receiver, voice_reporter):
                        task.cancel()
                    await asyncio.gather(watcher, receiver, voice_reporter, return_exceptions=True)
        except asyncio.CancelledError:
            break
        except Exception as e:
            print(f"Erro na conexão WebSocket: {e}. Tentando novamente em 3 segundos...")
            await asyncio.sleep(3)


def run_selftest(p, mic_info, loop_info, seconds=6):
    """Open both streams, capture for a few seconds, and report whether audio
    actually flowed and its peak level. Lets the user confirm system-audio
    capture in isolation (play a YouTube video while running this)."""
    counters = {"mic_frames": 0, "mic_peak": 0.0, "loop_frames": 0, "loop_peak": 0.0}

    def on_mic(block):
        counters["mic_frames"] += len(block)
        if len(block):
            counters["mic_peak"] = max(counters["mic_peak"], float(np.abs(block).max()))

    def on_loop(block, key=None):
        counters["loop_frames"] += len(block)
        if len(block):
            counters["loop_peak"] = max(counters["loop_peak"], float(np.abs(block).max()))

    loop_infos = [loop_info] if loop_info is not None else []
    mic_stream, loop_streams, _, _ = open_streams(p, mic_info, loop_infos, on_mic, on_loop)
    print(f"\nCapturando por {seconds}s... TOQUE UM VÍDEO/ÁUDIO AGORA para testar o loopback do sistema.")
    import time as _t
    _t.sleep(seconds)
    for s in [mic_stream] + list(loop_streams or []):
        if s is not None:
            s.stop_stream()
            s.close()

    print("\n=== Resultado do selftest ===")
    print(f"Microfone: {counters['mic_frames']} frames, pico {counters['mic_peak']:.4f}",
          "(OK)" if counters["mic_peak"] > 0.001 else "(SILÊNCIO — fale algo durante o teste)")
    if loop_info is None:
        print("Loopback do sistema: NENHUM dispositivo de loopback encontrado.")
    else:
        print(f"Loopback do sistema: {counters['loop_frames']} frames, pico {counters['loop_peak']:.4f}",
              "(OK — áudio do sistema capturado!)" if counters["loop_peak"] > 0.001
              else "(SILÊNCIO — nenhum áudio do sistema tocando, ou device errado)")


def main():
    parser = argparse.ArgumentParser(description="Captura de áudio de reunião (mic + sistema) do Windows para o Even G2.")
    parser.add_argument("--list", action="store_true", help="Listar dispositivos de áudio (incl. loopback)")
    parser.add_argument("--selftest", action="store_true", help="Testar captura por alguns segundos e reportar níveis")
    parser.add_argument("--url", default="ws://127.0.0.1:4011/v1/audio/stream", help="URL do WebSocket do provedor")
    parser.add_argument("--mic", type=int, default=None, help="Índice do dispositivo do Microfone")
    parser.add_argument("--loopback", type=int, default=None, help="Índice do dispositivo de Loopback do sistema")
    args = parser.parse_args()

    p = pyaudio.PyAudio()
    try:
        if args.list:
            print("=== Dispositivos de entrada ===")
            for i in range(p.get_device_count()):
                d = p.get_device_info_by_index(i)
                if d["maxInputChannels"] > 0:
                    print(f"  [{i}] {d['name']}  (in={d['maxInputChannels']}, {int(d['defaultSampleRate'])}Hz)")
            print("=== Dispositivos de loopback (saída do sistema) ===")
            try:
                for d in p.get_loopback_device_info_generator():
                    print(f"  [{d['index']}] {d['name']}  (in={d['maxInputChannels']}, {int(d['defaultSampleRate'])}Hz)")
            except Exception as e:
                print("  (nenhum / erro:", e, ")")
            return

        if args.selftest:
            mic_info = find_default_input(p, args.mic)
            loop_infos = ordered_loopback_devices(p)
            run_selftest(p, mic_info, loop_infos[0] if loop_infos else None)
            return

        # Settle loop. PortAudio snapshots the device list at init; right after
        # a Bluetooth profile switch that snapshot can list endpoints that are
        # already gone ("Invalid device", 2026-09-24 11:28) and miss the one
        # that just appeared. When the snapshot disagrees with what Windows
        # reports active, or an endpoint fails as invalid, re-init and retry.
        for attempt in range(1, STARTUP_SETTLE_ATTEMPTS + 1):
            mic_info = find_default_input(p, args.mic)
            loop_infos = []
            if args.loopback is not None:
                try:
                    loop_infos = [p.get_device_info_by_index(args.loopback)]
                except Exception as e:
                    print(f"Loopback configurado [{args.loopback}] invalido ({e}). Usando saida padrao.")
            if not loop_infos:
                loop_infos = ordered_loopback_devices(p)
            active = active_render_endpoints()
            listed = {strip_loopback_suffix(d["name"]) for d in loop_infos}
            snapshot_stale = active is not None and args.loopback is None and listed != set(active)

            mic_stream, loop_streams, opened, failed = open_streams(
                p, mic_info, loop_infos, mixer.push_mic, mixer.push_loopback
            )
            if (snapshot_stale or failed) and attempt < STARTUP_SETTLE_ATTEMPTS:
                print(f"[device] lista de dispositivos ainda instável (tentativa {attempt}/{STARTUP_SETTLE_ATTEMPTS}: "
                      f"listados={sorted(listed)} ativos={sorted(active or [])} falharam={[d['name'] for d in failed]}). "
                      f"Aguardando {STARTUP_SETTLE_DELAY_S}s.", flush=True)
                close_streams([mic_stream] + list(loop_streams))
                mixer.reset()
                p.terminate()
                time.sleep(STARTUP_SETTLE_DELAY_S)
                p = pyaudio.PyAudio()
                continue
            break

        initial_output = default_output_name(p)
        # Only track mic hot-switch when using the OS default (not a hardcoded index).
        initial_input = default_input_name(p) if args.mic is None else None
        known_endpoints = {d["name"] for d in loop_infos} | set(active or [])

        print(f"Microfone: {mic_info['name'] if mic_info else 'NENHUM'}")
        if loop_infos:
            print("Loopbacks do sistema:")
            for d in loop_infos:
                print(f"  [{d['index']}] {d['name']} ({int(d.get('defaultSampleRate') or 0)} Hz)")
        else:
            print("Loopback do sistema: NENHUM (só microfone)")
        print(f"Saída padrão atual: {initial_output}")
        if initial_input:
            print(f"Entrada padrão atual: {initial_input}")
        print(f"Loopbacks abertos: {len(loop_streams)}")
        if not loop_streams:
            print("AVISO: loopback indisponível; participantes remotos só serão capturados pelo microfone.")
        print("\nIniciando captura. O áudio é transmitido quando o Dashboard ou os óculos ativam a gravação.")
        print("Pressione Ctrl+C para encerrar.\n", flush=True)
        try:
            asyncio.run(send_audio(args.url, p, initial_output, initial_input, opened, known_endpoints,
                                   set(active) if active is not None else None, failed))
        except KeyboardInterrupt:
            print("\nEncerrado pelo usuário.")
        finally:
            close_streams([mic_stream] + list(loop_streams or []))
    finally:
        p.terminate()


if __name__ == "__main__":
    # Any top-level crash (device enumeration, PyAudio init, etc.) is printed
    # with context so it lands in the supervisor's log instead of vanishing
    # with the window. The supervisor restarts us; exit non-zero so it knows.
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        import traceback
        print(f"[FATAL] captura de áudio caiu: {exc}", flush=True)
        traceback.print_exc()
        sys.exit(1)
