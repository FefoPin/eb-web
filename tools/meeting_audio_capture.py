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

import numpy as np
import pyaudiowpatch as pyaudio
import websockets

TARGET_RATE = 16000      # what the provider's STT expects
CHANNELS = 1
BLOCK_SIZE = 1024        # mixed frames per chunk, at TARGET_RATE


class AudioMixer:
    """Two queues (mic + loopback) of ~16 kHz mono float32 blocks, mixed on
    demand into 16 kHz mono Int16 PCM bytes."""

    def __init__(self, block_size=BLOCK_SIZE):
        self.mic_q = queue.Queue()
        self.loop_q = queue.Queue()
        self.block_size = block_size
        self.mic_peak = 0.0
        self.loop_peak = 0.0
        self.loop_blocks_mixed = 0

    def push_mic(self, data):
        if len(data):
            self.mic_peak = max(self.mic_peak * 0.95, float(np.abs(data).max()))
        self.mic_q.put(data)

    def push_loopback(self, data):
        if len(data):
            self.loop_peak = max(self.loop_peak * 0.95, float(np.abs(data).max()))
        self.loop_q.put(data)

    def get_mixed_chunk(self):
        try:
            mic_data = self.mic_q.get(timeout=0.1)
        except queue.Empty:
            mic_data = np.zeros((self.block_size, 1), dtype=np.float32)

        loop_data = np.zeros((self.block_size, 1), dtype=np.float32)
        mixed_loop_blocks = 0
        # Several Windows apps can play through a device that is not the WASAPI
        # default. We open multiple loopbacks and drain their latest blocks into
        # one mixed loopback lane so remote Meet/Teams audio is not missed just
        # because Windows picked the wrong default output.
        for _ in range(16):
            try:
                candidate = self.loop_q.get_nowait()
            except queue.Empty:
                break
            if len(candidate) < self.block_size:
                pad = np.zeros((self.block_size - len(candidate), 1), dtype=np.float32)
                candidate = np.vstack([candidate, pad])
            loop_data += candidate[:self.block_size]
            mixed_loop_blocks += 1
        self.loop_blocks_mixed += mixed_loop_blocks

        if len(mic_data) < self.block_size:
            pad = np.zeros((self.block_size - len(mic_data), 1), dtype=np.float32)
            mic_data = np.vstack([mic_data, pad])
        if len(loop_data) < self.block_size:
            pad = np.zeros((self.block_size - len(loop_data), 1), dtype=np.float32)
            loop_data = np.vstack([loop_data, pad])

        mixed = mic_data[:self.block_size] + loop_data[:self.block_size]
        mixed = np.clip(mixed, -1.0, 1.0)
        pcm = (mixed * 32767).astype(np.int16)
        return pcm.tobytes()


mixer = AudioMixer()


def int16_bytes_to_mono16k(raw, channels, decimate):
    """Convert a callback's interleaved Int16 bytes to a (N,1) float32 block
    at ~16 kHz mono: normalize, downmix to mono, crude integer decimation."""
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        arr = arr.reshape(-1, channels).mean(axis=1)
    if decimate > 1:
        arr = arr[::decimate]
    return arr.reshape(-1, 1)


def decimate_for(rate):
    """Integer decimation factor to get from `rate` close to 16 kHz."""
    return max(1, round(rate / TARGET_RATE))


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
    loop_dec = decimate_for(loop_rate)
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
                input_device_index=loop_info["index"], frames_per_buffer=BLOCK_SIZE * loop_dec,
                stream_callback=lambda raw, n, t, s, ch=loop_ch: (on_loop(int16_bytes_to_mono16k(raw, ch, loop_dec)), pyaudio.paContinue),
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
        mic_dec = decimate_for(mic_rate)
        mic_ch = 1
        try:
            mic_stream = p.open(
                format=pyaudio.paInt16, channels=mic_ch, rate=mic_rate, input=True,
                input_device_index=mic_info["index"], frames_per_buffer=BLOCK_SIZE * mic_dec,
                stream_callback=lambda raw, n, t, s: (on_mic(int16_bytes_to_mono16k(raw, mic_ch, mic_dec)), pyaudio.paContinue),
            )
        except Exception as e:
            print(f"Nao foi possivel abrir o microfone ({e}).")

    for loop_info in loop_infos or []:
        loop_stream = open_loopback_stream(p, loop_info, on_loop)
        if loop_stream is not None:
            loop_streams.append(loop_stream)

    if not loop_streams:
        fallback_loop = find_default_output_loopback(p)
        if fallback_loop is not None:
            print(f"Tentando loopback padrao: {fallback_loop['name']} [{fallback_loop['index']}]")
            loop_stream = open_loopback_stream(p, fallback_loop, on_loop)
            if loop_stream is not None:
                loop_streams.append(loop_stream)

    return mic_stream, loop_streams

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


async def send_audio(url, p=None, initial_output=None, initial_input=None):
    recording = False
    sent = 0
    ticks = 0
    status_url = status_url_for_audio_ws(url)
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
                try:
                    while True:
                        pcm_bytes = await asyncio.to_thread(mixer.get_mixed_chunk)
                        if recording:
                            await ws.send(pcm_bytes)
                            sent += 1
                        else:
                            await asyncio.sleep(0.05)

                        ticks += 1
                        # Fallback sync: if a WebSocket command is missed, the
                        # provider status remains authoritative. This keeps
                        # YouTube/Meet loopback from looking alive in telemetry
                        # while sending zero PCM frames.
                        if ticks % 20 == 0:
                            desired = await asyncio.to_thread(fetch_provider_recording, status_url)
                            if desired is not None and desired != recording:
                                recording = desired
                                print(
                                    "\n🔴 GRAVAÇÃO SINCRONIZADA — transmitindo áudio (mic + sistema)..."
                                    if recording else
                                    "\n⏹ GRAVAÇÃO SINCRONIZADA — aguardando próximo comando...",
                                    flush=True,
                                )
                        # Heartbeat (~every 10s) so the supervisor log shows liveness.
                        if ticks % 100 == 0:
                            print(
                                f"[heartbeat] vivo | gravando={'SIM' if recording else 'nao'} | "
                                f"chunks enviados={sent} | mic_peak={mixer.mic_peak:.4f} | loop_peak={mixer.loop_peak:.4f} "
                                f"| loop_blocks={mixer.loop_blocks_mixed}",
                                flush=True,
                            )
                            try:
                                cur_out = initial_output
                                if p is not None:
                                    try:
                                        cur_out = default_output_name(p)
                                    except Exception:
                                        pass
                                loopback_hfp = is_hfp_device(cur_out)

                                await ws.send(json.dumps({
                                    "type": "pc_audio_state",
                                    "recording": recording,
                                    "micPeak": mixer.mic_peak,
                                    "loopPeak": mixer.loop_peak,
                                    "loopBlocksMixed": mixer.loop_blocks_mixed,
                                    "loopbackHfp": loopback_hfp,
                                }))
                            except Exception:
                                pass
                        # Device watch (~every 3s): if the default output or input
                        # changed (Bluetooth (dis)connect, Teams HFP switch), exit
                        # so the supervisor restarts us and re-picks the right devices.
                        if p is not None and ticks % 30 == 0:
                            if initial_output is not None:
                                cur_out = await asyncio.to_thread(default_output_name, p)
                                if cur_out and cur_out != initial_output:
                                    print(f"[device] saída padrão mudou de '{initial_output}' para '{cur_out}'. "
                                          f"Saindo para o supervisor re-selecionar o loopback.", flush=True)
                                    receiver.cancel()
                                    return
                            if initial_input is not None:
                                cur_in = await asyncio.to_thread(default_input_name, p)
                                if cur_in and cur_in != initial_input:
                                    print(f"[device] microfone padrão mudou de '{initial_input}' para '{cur_in}'. "
                                          f"Saindo para o supervisor re-selecionar o microfone.", flush=True)
                                    receiver.cancel()
                                    return
                except asyncio.CancelledError:
                    receiver.cancel()
                    break
                except websockets.ConnectionClosed:
                    receiver.cancel()
                    raise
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

    def on_loop(block):
        counters["loop_frames"] += len(block)
        if len(block):
            counters["loop_peak"] = max(counters["loop_peak"], float(np.abs(block).max()))

    loop_infos = [loop_info] if loop_info is not None else []
    mic_stream, loop_streams = open_streams(p, mic_info, loop_infos, on_mic, on_loop)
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

        mic_info = find_default_input(p, args.mic)
        loop_infos = []
        if args.loopback is not None:
            try:
                loop_infos = [p.get_device_info_by_index(args.loopback)]
            except Exception as e:
                print(f"Loopback configurado [{args.loopback}] invalido ({e}). Usando saida padrao.")
        if not loop_infos:
            loop_infos = ordered_loopback_devices(p)
        initial_output = default_output_name(p)
        # Only track mic hot-switch when using the OS default (not a hardcoded index).
        initial_input = default_input_name(p) if args.mic is None else None

        print(f"Microfone: {mic_info['name'] if mic_info else 'NENHUM'}")
        if loop_infos:
            print("Loopbacks do sistema:")
            for d in loop_infos:
                print(f"  [{d['index']}] {d['name']}")
        else:
            print("Loopback do sistema: NENHUM (só microfone)")
        print(f"Saída padrão atual: {initial_output}")
        if initial_input:
            print(f"Entrada padrão atual: {initial_input}")

        if args.selftest:
            run_selftest(p, mic_info, loop_infos[0] if loop_infos else None)
            return

        mic_stream, loop_streams = open_streams(
            p, mic_info, loop_infos, mixer.push_mic, mixer.push_loopback
        )
        print(f"Loopbacks abertos: {len(loop_streams)}")
        if not loop_streams:
            print("AVISO: loopback indisponível; participantes remotos só serão capturados pelo microfone.")
        print("\nIniciando captura. O áudio é transmitido quando o Dashboard ou os óculos ativam a gravação.")
        print("Pressione Ctrl+C para encerrar.\n", flush=True)
        try:
            asyncio.run(send_audio(args.url, p, initial_output, initial_input))
        except KeyboardInterrupt:
            print("\nEncerrado pelo usuário.")
        finally:
            for s in [mic_stream] + list(loop_streams or []):
                if s is not None:
                    try:
                        s.stop_stream()
                        s.close()
                    except Exception:
                        pass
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
