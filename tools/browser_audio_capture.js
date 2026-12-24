/* Browser microphone + shared-tab or loopback-input capture. No video leaves
 * the browser. Exported for deterministic permission/lifecycle tests. */
(function (root) {
  "use strict";
  // Is the user talking, and is the other side? The provider keeps the answer
  // on screen until the user has finished saying it (tools/answer_stage.js).
  // Same rule and numbers as VoiceActivity in meeting_audio_capture.py: with
  // loudspeakers the microphone hears the call, its level rises and falls with
  // it, and the result is not `reliable`. One feed() per ~64 ms block.
  const FLOOR = 0.004, ABOVE_NOISE = 3, HANGOVER = 9, WINDOW = 47, MAX_LAG = 6;
  function correlation(a, b) {
    const n = a.length;
    if (n < 20) return 0;
    const mean = list => list.reduce((sum, value) => sum + value, 0) / n;
    const ma = mean(a), mb = mean(b);
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; ab += x * y; aa += x * x; bb += y * y; }
    return aa / n < 1e-10 || bb / n < 1e-10 ? 0 : ab / Math.sqrt(aa * bb);
  }
  class VoiceActivity {
    constructor() {
      this.lanes = { mic: this.lane(), call: this.lane() };
      this.echo = false;
      this.callHeard = false;
    }
    lane() { return { env: [], noise: FLOOR, recent: [], hold: 0 }; }
    active(lane, level) {
      lane.env = [...lane.env, level].slice(-WINDOW);
      lane.noise = level < lane.noise ? level : lane.noise + (level - lane.noise) * 0.002;
      lane.recent = [...lane.recent, level > Math.max(FLOOR, lane.noise * ABOVE_NOISE)].slice(-4);
      if (lane.recent.filter(Boolean).length >= 2) lane.hold = HANGOVER;
      else if (lane.hold) lane.hold--;
      return lane.hold > 0;
    }
    feed(micLevel, callLevel) {
      const mic = this.active(this.lanes.mic, micLevel);
      const call = this.active(this.lanes.call, callLevel);
      this.callHeard = this.callHeard || call;
      if (mic && call) {
        let score = 0;
        for (let lag = 0; lag <= MAX_LAG; lag++) {
          score = Math.max(score, correlation(this.lanes.mic.env.slice(lag), this.lanes.call.env.slice(0, this.lanes.call.env.length - lag)));
        }
        this.echo = score >= (this.echo ? 0.35 : 0.6);
      } else if (call) this.echo = false;
      return { self: mic && !(call && this.echo), other: call, reliable: this.callHeard && !this.echo };
    }
  }
  function levelOf(analyser, buffer) {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (const sample of buffer) sum += sample * sample;
    return Math.sqrt(sum / buffer.length);
  }
  class BrowserMeetingCapture {
    constructor(env = root, onFailure = () => {}) {
      this.env = env;
      this.onFailure = onFailure;
      this.streams = [];
      this.nodes = [];
      this.analysers = [];
      this.voice = null;
      this.active = false;
      this.generation = 0;
    }
    async prepare({ mode = "tab", microphone = "", loopback = "" } = {}) {
      if (this.socket) throw new Error("Audio capture is already open.");
      if (!["tab", "microphone", "input"].includes(mode)) throw new Error("Choose a valid audio source.");
      const env = this.env;
      const media = env.navigator?.mediaDevices;
      if (!env.isSecureContext || !media?.getUserMedia || !env.AudioWorkletNode) {
        throw new Error("Use a current Chrome or Edge browser at localhost (or HTTPS) for audio capture.");
      }
      if (mode === "tab" && !media.getDisplayMedia) throw new Error("This browser cannot share tab audio. Use Chrome/Edge, or explicitly choose microphone only.");
      if (mode === "input" && (!microphone || !loopback || loopback === microphone)) throw new Error("Choose an explicit microphone and a separate virtual audio input for the call.");
      const generation = ++this.generation;
      const trackStream = async promise => {
        const stream = await promise;
        if (generation !== this.generation) {
          stream.getTracks().forEach(track => track.stop());
          throw new Error("Audio preparation cancelled.");
        }
        this.streams.push(stream);
        return stream;
      };
      try {
        // Must be invoked synchronously from the user's click, before awaits.
        const displayPromise = mode === "tab" ? trackStream(media.getDisplayMedia({
          video: { displaySurface: "browser" }, audio: { suppressLocalAudioPlayback: false },
          selfBrowserSurface: "exclude", systemAudio: "include", surfaceSwitching: "exclude",
        })) : null;
        // Install a rejection handler immediately while AudioContext resumes.
        if (displayPromise) displayPromise.catch(() => {});
        this.context = new env.AudioContext();
        await this.context.resume();
        const shared = displayPromise ? await displayPromise : null;
        if (shared && !shared.getAudioTracks().length) throw new Error("No call audio was shared. Choose the meeting tab and enable Share tab audio. For desktop apps, use a configured virtual audio input.");
        const mic = await trackStream(media.getUserMedia({ audio: {
          ...(microphone ? { deviceId: { exact: microphone } } : {}),
          echoCancellation: true, noiseSuppression: true, autoGainControl: true,
        }, video: false }));
        if (!mic.getAudioTracks().length) throw new Error("The selected microphone has no audio track.");
        let call = shared;
        if (mode === "input") call = await trackStream(media.getUserMedia({ audio: {
          deviceId: { exact: loopback }, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        }, video: false }));
        if (call && !call.getAudioTracks().length) throw new Error("The selected call input has no audio track.");
        if (this.streams.some(stream => stream.getTracks().some(track => track.readyState === "ended"))) throw new Error("Audio sharing ended during setup. Start again and keep sharing enabled.");
        await this.context.audioWorklet.addModule("/v1/meeting/browser-audio-worklet.js");
        if (generation !== this.generation) throw new Error("Audio preparation cancelled.");
        this.worklet = new env.AudioWorkletNode(this.context, "eb-meeting-pcm");
        for (const stream of [mic, call].filter(Boolean)) {
          const source = this.context.createMediaStreamSource(new env.MediaStream(stream.getAudioTracks()));
          const gain = this.context.createGain();
          gain.gain.value = call ? 0.5 : 1;
          source.connect(gain).connect(this.worklet);
          this.nodes.push(source, gain);
          // Listen to each side before they are mixed. Without a separate call
          // there is nothing to compare, and the provider uses time and pauses.
          if (call && this.context.createAnalyser) {
            const analyser = this.context.createAnalyser();
            analyser.fftSize = 2048;
            source.connect(analyser);
            this.nodes.push(analyser);
            this.analysers.push(analyser);
          }
        }
        const muted = this.context.createGain();
        muted.gain.value = 0;
        this.worklet.connect(muted).connect(this.context.destination);
        this.nodes.push(this.worklet, muted);
        this.id = env.crypto.randomUUID();
        const url = new URL("/v1/audio/stream", env.location.href);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        url.searchParams.set("browserCapture", this.id);
        this.socket = new env.WebSocket(url.href);
        await new Promise((resolve, reject) => {
          const timer = env.setTimeout(() => reject(new Error("Audio connection timed out.")), 8000);
          const done = error => { env.clearTimeout(timer); error ? reject(error) : resolve(); };
          this.socket.onopen = () => this.socket.send(JSON.stringify({ type: "browser_audio_ready" }));
          this.socket.onerror = () => done(new Error("Cannot connect audio to EB-Web."));
          this.socket.onclose = () => { done(new Error("Audio connection closed.")); this.fail("Audio connection lost. The meeting is paused; use Resume to reconnect."); };
          this.socket.onmessage = event => {
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
            if (message.type === "browser_audio_ready") done();
            if (message.command === "start") this.active = true;
            if (message.command === "stop") void this.stop();
          };
        });
        this.worklet.port.onmessage = event => {
          if (!this.active || this.socket?.readyState !== 1) return;
          if (this.socket.bufferedAmount > 256000) return this.fail("Audio connection is too slow. The meeting is paused; use Resume.");
          this.socket.send(event.data);
          this.reportVoice();
        };
        for (const stream of this.streams) for (const track of stream.getTracks()) {
          track.onended = () => this.fail("Audio sharing or microphone ended. The meeting is paused; use Resume to reconnect.");
        }
        this.context.onstatechange = () => {
          if (this.active && this.context?.state !== "running") this.fail("Browser audio was suspended. The meeting is paused; use Resume.");
        };
        return this.id;
      } catch (error) { await this.stop(); throw error; }
    }
    // Runs on the audio clock (one block every ~64 ms): a page timer is
    // throttled while this tab is behind the call.
    reportVoice() {
      if (this.analysers.length !== 2) return;
      this.voice ||= { activity: new VoiceActivity(), buffer: new Float32Array(2048), last: "", blocks: 0 };
      const { activity, buffer } = this.voice;
      const state = activity.feed(levelOf(this.analysers[0], buffer), levelOf(this.analysers[1], buffer));
      const key = JSON.stringify(state);
      // On every change, and about once a second so the provider knows it is live.
      if (key === this.voice.last && ++this.voice.blocks < 15) return;
      this.voice.last = key;
      this.voice.blocks = 0;
      this.socket.send(JSON.stringify({ type: "voice_activity", ...state }));
    }
    fail(message) { void this.stop(); this.onFailure(message); }
    async stop() {
      this.generation++;
      this.active = false;
      for (const stream of this.streams) for (const track of stream.getTracks()) { track.onended = null; track.stop(); }
      this.streams = [];
      if (this.socket) { this.socket.onclose = this.socket.onerror = this.socket.onmessage = null; this.socket.close(); this.socket = null; }
      for (const node of this.nodes) { try { node.disconnect(); } catch {} }
      this.nodes = [];
      this.analysers = [];
      this.voice = null;
      if (this.worklet) { this.worklet.port.onmessage = null; this.worklet = null; }
      const context = this.context;
      this.context = null;
      if (context) { context.onstatechange = null; await context.close().catch(() => {}); }
    }
  }
  if (typeof module !== "undefined") module.exports = { BrowserMeetingCapture, VoiceActivity };
  else root.BrowserMeetingCapture = BrowserMeetingCapture;
})(typeof globalThis !== "undefined" ? globalThis : this);
