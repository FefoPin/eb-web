"""Regression tests for the pure signal/device logic of meeting_audio_capture.

Run: python -m unittest tools/test_meeting_audio_capture.py
(also driven by tools/meeting_audio_capture.test.js under `npm test`).

These pin the three defects behind the 2026-09-28 / 2026-09-29 meetings where
remote Teams speech disappeared while the user's own mic stayed fine.
"""

import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import meeting_audio_capture as cap  # noqa: E402


class FakeClock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


def ramp(start, n):
    return (np.arange(start, start + n, dtype=np.float32) / 100000.0).reshape(-1, 1)


class MixerOrderTests(unittest.TestCase):
    def test_two_queued_blocks_from_one_endpoint_are_played_in_order_not_superimposed(self):
        # Callback jitter: the loopback delivered two blocks between two mic
        # blocks. The old mixer summed them into ONE output slot, losing 64 ms
        # of remote speech and smearing the rest.
        m = cap.AudioMixer(block_size=4, clock=FakeClock())
        m.push_loopback(np.array([[0.1], [0.2], [0.3], [0.4]], dtype=np.float32), key=7)
        m.push_loopback(np.array([[0.5], [0.6], [0.7], [0.8]], dtype=np.float32), key=7)
        m.push_mic(np.zeros((4, 1), dtype=np.float32))
        m.push_mic(np.zeros((4, 1), dtype=np.float32))
        first = np.frombuffer(m.get_mixed_chunk(wait=0), dtype=np.int16) / 32767.0
        second = np.frombuffer(m.get_mixed_chunk(wait=0), dtype=np.int16) / 32767.0
        np.testing.assert_allclose(first, [0.1, 0.2, 0.3, 0.4], atol=1e-3)
        np.testing.assert_allclose(second, [0.5, 0.6, 0.7, 0.8], atol=1e-3)

    def test_different_endpoints_are_summed_at_the_same_instant(self):
        m = cap.AudioMixer(block_size=2, clock=FakeClock())
        m.push_loopback(np.array([[0.1], [0.1]], dtype=np.float32), key="headset")
        m.push_loopback(np.array([[0.2], [0.2]], dtype=np.float32), key="speakers")
        m.push_mic(np.array([[0.3], [0.3]], dtype=np.float32))
        out = np.frombuffer(m.get_mixed_chunk(wait=0), dtype=np.int16) / 32767.0
        np.testing.assert_allclose(out, [0.6, 0.6], atol=1e-3)

    def test_no_sample_of_long_system_speech_is_lost_under_jitter(self):
        # 5 s of continuous "system audio" arriving in irregular bursts while the
        # mic ticks steadily: every sample must come out exactly once, in order.
        block = 1024
        m = cap.AudioMixer(block_size=block, clock=FakeClock())
        total_blocks = int(5 * cap.TARGET_RATE / block)
        # Loop blocks delivered per mic tick: bursty, but the same average rate
        # as the mic (7 blocks per 7 ticks), which is what a live device does.
        pattern = [0, 2, 1, 0, 2, 1, 1]
        pushed = 0
        out = []
        i = 0
        while pushed < total_blocks or m.loops[1].buf.size:
            burst = pattern[i % len(pattern)]
            for _ in range(burst):
                if pushed < total_blocks:
                    m.push_loopback(ramp(pushed * block, block), key=1)
                    pushed += 1
            m.push_mic(np.zeros((block, 1), dtype=np.float32))
            out.append(np.frombuffer(m.get_mixed_chunk(wait=0), dtype=np.int16))
            i += 1
        # Float32 so the 1/32767 quantisation step can be compared exactly.
        flat = np.concatenate(out).astype(np.float64)
        expected = np.floor(np.arange(total_blocks * block, dtype=np.float64) / 100000.0 * 32767)
        # Strip the leading silence the pattern introduces, then the stream must
        # equal the ramp sample-for-sample (no loss, no overlap, no reorder).
        first = int(np.flatnonzero(flat)[0])
        got = flat[first - int(np.flatnonzero(expected)[0]):][: expected.size]
        np.testing.assert_allclose(got, expected, atol=1.0)
        self.assertEqual(m.loop_samples_dropped(), 0)

    def test_backlog_is_bounded_and_drops_are_counted(self):
        m = cap.AudioMixer(block_size=1024, clock=FakeClock())
        for k in range(20):  # 20 blocks ~ 1.28 s with no consumer
            m.push_loopback(np.full((1024, 1), 0.01, dtype=np.float32), key=1)
        self.assertLessEqual(m.loops[1].buf.size, cap.MAX_LANE_BACKLOG)
        self.assertEqual(m.loop_samples_dropped(), 20 * 1024 - cap.MAX_LANE_BACKLOG)

    def test_missing_mic_never_stalls_the_mixer(self):
        m = cap.AudioMixer(block_size=4, clock=FakeClock())
        m.push_loopback(np.array([[0.5]] * 4, dtype=np.float32), key=1)
        out = np.frombuffer(m.get_mixed_chunk(wait=0), dtype=np.int16) / 32767.0
        np.testing.assert_allclose(out, [0.5] * 4, atol=1e-3)

    def test_seconds_since_last_loop_block(self):
        clock = FakeClock()
        m = cap.AudioMixer(block_size=4, clock=clock)
        clock.t += 3.0
        # No block yet: silence is measured from the mixer's own start, so a
        # restarted capture that never gets a block still reads as growing
        # silence rather than "unknown" (the 2026-09-28 restart).
        self.assertAlmostEqual(m.loop_seconds_since_block(), 3.0, places=3)
        self.assertFalse(m.loop_has_blocks())
        m.push_loopback(np.zeros((4, 1), dtype=np.float32), key=1)
        self.assertTrue(m.loop_has_blocks())
        clock.t += 7.4
        self.assertAlmostEqual(m.loop_seconds_since_block(), 7.4, places=3)


class ResampleTests(unittest.TestCase):
    def test_48k_becomes_16k_with_one_third_of_the_samples(self):
        out = cap.resample_to_16k(np.ones(3072, dtype=np.float32), 48000)
        self.assertEqual(out.size, 1024)

    def test_hands_free_8k_is_upsampled_not_sent_at_double_speed(self):
        # 1 s of a Bluetooth Hands-Free endpoint must stay 1 s at 16 kHz.
        one_second = np.sin(np.linspace(0, 2 * np.pi * 200, 8000)).astype(np.float32)
        out = cap.resample_to_16k(one_second, 8000)
        self.assertEqual(out.size, 16000)

    def test_44k1_keeps_its_duration(self):
        out = cap.resample_to_16k(np.zeros(44100, dtype=np.float32), 44100)
        self.assertEqual(out.size, 16000)

    def test_integer_decimation_filters_instead_of_aliasing(self):
        # A 20 kHz tone at 48 kHz is inaudible to 16 kHz STT. Picking every
        # third sample folded it to 4 kHz at full level; averaging must
        # attenuate it strongly.
        t = np.arange(48000) / 48000.0
        tone = np.sin(2 * np.pi * 20000 * t).astype(np.float32)
        picked = tone[::3]
        averaged = cap.resample_to_16k(tone, 48000)
        self.assertGreater(np.abs(picked).max(), 0.8)
        self.assertLess(np.abs(averaged).max(), 0.3)

    def test_frames_per_buffer_targets_one_16k_block(self):
        self.assertEqual(cap.frames_per_buffer_for(48000), 3072)
        self.assertEqual(cap.frames_per_buffer_for(16000), 1024)
        self.assertEqual(cap.frames_per_buffer_for(8000), 512)


class EndpointWatchTests(unittest.TestCase):
    OPENED = [
        "Speakers (Realtek(R) Audio) [Loopback]",
        "LG HDR 4K (HD Audio Driver for Display Audio) [Loopback]",
    ]

    def test_hands_free_endpoint_appearing_is_detected_even_if_default_is_unchanged(self):
        # 2026-09-28 14:00: the headset flipped to Hands-Free, the default
        # output settled on Speakers and never changed again.
        active = {"Speakers (Realtek(R) Audio)", "LG HDR 4K (HD Audio Driver for Display Audio)",
                  "Headset (soundcore P31i Hands-Free)"}
        appeared, vanished = cap.endpoint_change(self.OPENED, self.OPENED, active)
        self.assertEqual(appeared, {"Headset (soundcore P31i Hands-Free)"})
        self.assertEqual(vanished, set())

    def test_opened_endpoint_vanishing_is_detected(self):
        opened = self.OPENED + ["Headphones (soundcore P31i) [Loopback]"]
        active = {"Speakers (Realtek(R) Audio)", "LG HDR 4K (HD Audio Driver for Display Audio)"}
        appeared, vanished = cap.endpoint_change(opened, opened, active)
        self.assertEqual(vanished, {"Headphones (soundcore P31i)"})

    def test_endpoint_that_failed_to_open_never_causes_a_restart_loop(self):
        known = self.OPENED + ["156XD (3- HD Audio Driver for Display Audio) [Loopback]"]
        active = {"Speakers (Realtek(R) Audio)", "LG HDR 4K (HD Audio Driver for Display Audio)",
                  "156XD (3- HD Audio Driver for Display Audio)"}
        self.assertEqual(cap.endpoint_change(self.OPENED, known, active), (set(), set()))

    def test_a_name_the_os_never_reported_cannot_cause_a_restart_loop(self):
        # If PyAudio and pycaw ever name one device differently, the opened
        # name is never "active" — it must not be judged vanished every check.
        opened = ["Odd Name (Truncated [Loopback]"]
        active_at_start = {"Odd Name (Truncated Driver)"}
        appeared, vanished = cap.endpoint_change(opened, opened + list(active_at_start),
                                                 active_at_start, verifiable_names=active_at_start)
        self.assertEqual((appeared, vanished), (set(), set()))

    def test_reset_discards_audio_from_closed_streams(self):
        m = cap.AudioMixer(block_size=4, clock=FakeClock())
        m.push_loopback(np.full((4, 1), 0.5, dtype=np.float32), key=21)
        m.push_mic(np.full((4, 1), 0.5, dtype=np.float32))
        m.reset()
        out = np.frombuffer(m.get_mixed_chunk(wait=0), dtype=np.int16)
        self.assertFalse(out.any())
        self.assertFalse(m.loop_has_blocks())

    def test_change_must_persist_before_it_counts(self):
        c = cap.ChangeConfirmer(needed=2)
        change = ("endpoints", frozenset({"Headset"}), frozenset())
        self.assertFalse(c.observe(change))
        self.assertTrue(c.observe(change))

    def test_a_flap_that_reverts_is_ignored(self):
        c = cap.ChangeConfirmer(needed=2)
        self.assertFalse(c.observe(("output", "Speakers")))
        self.assertFalse(c.observe(None))
        self.assertFalse(c.observe(("output", "Speakers")))


class SenderStallTests(unittest.TestCase):
    """2026-10-14: from 2026-09-30 on, meetings reached the provider with 53-79%
    of their audio. Anything that held the sender up for more than 0.5 s (the
    provider's status call took 3.7 s while busy) overflowed the mic lane and the
    audio was thrown away. The lanes must ride out a stall and stay aligned."""

    def test_mic_lane_survives_a_five_second_stall(self):
        mixer = cap.AudioMixer(clock=lambda: 0.0)
        blocks = int(5.0 / cap.BLOCK_SECONDS)
        for _ in range(blocks):  # nobody consumes for 5 s
            mixer.push_mic(np.full(cap.BLOCK_SIZE, 0.1, dtype=np.float32))
            mixer.push_loopback(np.full(cap.BLOCK_SIZE, 0.2, dtype=np.float32), key="call")
        self.assertEqual(mixer.mic_samples_dropped(), 0)
        self.assertEqual(mixer.loop_samples_dropped(), 0, "the call lane grows with the mic, it is not trimmed")
        out = [mixer.get_mixed_chunk(wait=0) for _ in range(blocks)]
        self.assertEqual(len(out), blocks)
        self.assertTrue(all(np.frombuffer(b, dtype=np.int16).min() > 0 for b in out), "no silence holes after the stall")

    def test_loopback_running_ahead_of_the_mic_is_still_bounded(self):
        mixer = cap.AudioMixer(clock=lambda: 0.0)
        for _ in range(100):  # 6.4 s of call audio, no mic at all
            mixer.push_loopback(np.full(cap.BLOCK_SIZE, 0.2, dtype=np.float32), key="call")
        self.assertLessEqual(mixer.loops["call"].buf.size, cap.MAX_LANE_BACKLOG)

    def test_a_stall_longer_than_the_cap_drops_the_oldest_audio_only(self):
        mixer = cap.AudioMixer(clock=lambda: 0.0)
        for _ in range(int(12.0 / cap.BLOCK_SECONDS)):
            mixer.push_mic(np.full(cap.BLOCK_SIZE, 0.1, dtype=np.float32))
        self.assertEqual(mixer.mic.buf.size, cap.MAX_MIC_BACKLOG)
        self.assertGreater(mixer.mic_samples_dropped(), 0)


class VoiceActivityTests(unittest.TestCase):
    """Whose voice is it? Synthetic speech: noise shaped by a random envelope."""

    BLOCK = 1024

    def setUp(self):
        self.rng = np.random.default_rng(7)

    def speech(self, seconds, level=0.08):
        blocks = int(seconds / 0.064)
        # Syllables: the level changes every ~200 ms and sometimes drops to 0.
        gates = np.repeat(self.rng.choice([0.0, 0.4, 0.7, 1.0], size=blocks // 3 + 1), 3)[:blocks]
        return [self.rng.normal(0, level * g + 1e-6, self.BLOCK).astype(np.float32) for g in gates]

    def quiet(self, seconds, level=0.0008):
        return [self.rng.normal(0, level, self.BLOCK).astype(np.float32) for _ in range(int(seconds / 0.064))]

    def run_lanes(self, voice, mic, loop):
        return [dict(voice.feed(m, l)) for m, l in zip(mic, loop)]

    def share(self, states, key):
        return sum(s[key] for s in states) / len(states)

    def test_headset_tells_the_two_voices_apart(self):
        voice = cap.VoiceActivity()
        self.run_lanes(voice, self.quiet(2), self.quiet(2, 1e-6))
        them = self.run_lanes(voice, self.quiet(8), self.speech(8))
        self.assertLess(self.share(them, "self"), 0.05)
        self.assertGreater(self.share(them, "other"), 0.8)
        self.assertTrue(them[-1]["reliable"])
        me = self.run_lanes(voice, self.speech(8), self.quiet(8, 1e-6))
        self.assertGreater(self.share(me, "self"), 0.8)
        after = self.run_lanes(voice, self.quiet(3), self.quiet(3, 1e-6))
        self.assertFalse(after[-1]["self"])

    def test_loudspeakers_are_not_taken_for_the_user(self):
        voice = cap.VoiceActivity()
        self.run_lanes(voice, self.quiet(2), self.quiet(2, 1e-6))
        call = self.speech(12)
        # The microphone hears the call three blocks later, quieter, plus room.
        heard = self.quiet(12)
        for i in range(3, len(call)):
            heard[i] = heard[i] + call[i - 3] * 0.3
        states = self.run_lanes(voice, heard, call)[40:]
        self.assertLess(self.share(states, "self"), 0.2)
        self.assertLess(self.share(states, "reliable"), 0.2)

    def test_talking_over_the_call_still_counts_as_the_user(self):
        voice = cap.VoiceActivity()
        self.run_lanes(voice, self.quiet(2), self.quiet(2, 1e-6))
        self.run_lanes(voice, self.quiet(4), self.speech(4))
        states = self.run_lanes(voice, self.speech(8), self.speech(8))
        self.assertGreater(self.share(states, "self"), 0.7)

    def test_one_room_without_a_call_is_not_reliable(self):
        voice = cap.VoiceActivity()
        states = self.run_lanes(voice, self.speech(10), self.quiet(10, 0.0))
        self.assertFalse(any(s["reliable"] for s in states))

    def test_a_steady_fan_is_not_a_voice(self):
        voice = cap.VoiceActivity()
        states = self.run_lanes(voice, self.quiet(60, 0.003), self.quiet(60, 1e-6))
        self.assertLess(self.share(states, "self"), 0.02)

    def test_the_mix_is_unchanged(self):
        mixer = cap.AudioMixer(block_size=4)
        mixer.push_mic(np.array([0.1, 0.2, 0.3, 0.4]))
        mixer.push_loopback(np.array([0.1, 0.1, 0.1, 0.1]))
        got = np.frombuffer(mixer.get_mixed_chunk(wait=0), dtype=np.int16) / 32767
        np.testing.assert_allclose(got, [0.2, 0.3, 0.4, 0.5], atol=1e-3)


class AudioPumpStaysLeanTests(unittest.TestCase):
    """The loop that sends audio must never wait for anything slow again."""

    def test_the_pump_only_mixes_and_sends(self):
        import inspect
        source = inspect.getsource(cap.send_audio)
        pump = source.split("# The audio pump", 1)[1].split("finally:", 1)[0]
        for slow in ("fetch_provider_recording", "audio_session_rows", "default_output_name",
                     "default_input_name", "active_render_endpoints", "json.dumps"):
            self.assertNotIn(slow, pump, f"{slow} is back on the audio path")
        self.assertIn("get_mixed_chunk", pump)


class OutputSwitchTests(unittest.TestCase):
    """Every active output is looped back, so switching the default between two
    of them must not restart the capture (7-13 s of audio lost each time)."""

    def test_switch_between_captured_outputs_is_not_a_device_change(self):
        opened = ["Headphones (soundcore P31i) [Loopback]", "Speakers (Realtek(R) Audio) [Loopback]"]
        self.assertTrue(cap.output_already_captured("Speakers (Realtek(R) Audio)", opened))
        self.assertTrue(cap.output_already_captured("Headphones (soundcore P31i)", opened))

    def test_a_new_output_still_restarts(self):
        opened = ["Speakers (Realtek(R) Audio) [Loopback]"]
        self.assertFalse(cap.output_already_captured("Headset (soundcore P31i Hands-Free)", opened))
        self.assertFalse(cap.output_already_captured("", opened))

    def test_truncated_names_still_match(self):
        self.assertTrue(cap.output_already_captured("Speakers (Realtek(R) Audio)", ["Speakers (Realtek(R) Au [Loopback]"]))


class CallSessionTests(unittest.TestCase):
    """2026-10-03: which call app is playing, and on which output."""

    def test_teams_on_hands_free_is_reported_with_its_endpoint(self):
        rows = [
            ("Headset (soundcore P31i Hands-Free)", "ms-teams.exe", 1),
            ("Speakers (Realtek(R) Audio)", "chrome.exe", 1),
        ]
        state = cap.call_sessions_from(rows)
        self.assertTrue(state["active"])
        self.assertEqual(state["apps"], ["ms-teams.exe"])
        self.assertEqual(state["endpoints"], ["Headset (soundcore P31i Hands-Free)"])

    def test_inactive_or_non_call_sessions_are_not_a_call(self):
        rows = [("Speakers", "ms-teams.exe", 0), ("Speakers", "spotify.exe", 1)]
        self.assertFalse(cap.call_sessions_from(rows)["active"])
        self.assertFalse(cap.call_sessions_from(None)["active"])

    def test_process_name_case_does_not_matter(self):
        self.assertTrue(cap.call_sessions_from([("Speakers", "Zoom.exe", 1)])["active"])


if __name__ == "__main__":
    unittest.main()
