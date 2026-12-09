// 일부 안드로이드 Chrome 기기에서는 Web Audio 출력만 들리지 않고 <audio> 재생은 정상이다.
// 안드로이드에서는 AudioContext 를 대체해, 게임이 예약한 효과음을 OfflineAudioContext 로
// 미리 계산한 뒤 WAV 로 만들어 <audio> 로 재생한다.
// 끝나는 시각이 없는 소리(배경 반복음)는 이 방식으로 재생하지 않는다.
// 주소 뒤에 ?webaudio 를 붙이면 원래 방식으로, ?audiofallback 을 붙이면 이 방식으로 강제한다.
(function () {
  'use strict';
  var Native = window.AudioContext || window.webkitAudioContext;
  if (!Native) return;

  var query = new URLSearchParams(location.search);
  var playThroughAudioElement =
    query.has('audiofallback') || (/Android/i.test(navigator.userAgent) && !query.has('webaudio'));

  if (!playThroughAudioElement) {
    resumeNativeContextsOnGesture();
    return;
  }

  var RATE = 44100;
  var MAX_SECONDS = 8;
  var SILENCE_PEAK = 0.0005;
  var stats = (window.__audioFallback = { played: 0, lastPeak: 0, lastSeconds: 0 });

  // 한 번의 동기 실행 안에서는 같은 시각을 돌려준다. 그 시각이 묶음의 기준 시각이 된다.
  var frozenTime = null;
  function now() {
    if (frozenTime === null) {
      frozenTime = performance.now() / 1000;
      queueMicrotask(function () { frozenTime = null; });
    }
    return frozenTime;
  }

  var TIME_ARG_INDEX = {
    setValueAtTime: 1,
    linearRampToValueAtTime: 1,
    exponentialRampToValueAtTime: 1,
    setTargetAtTime: 1,
    setValueCurveAtTime: 1,
    cancelScheduledValues: 0,
    cancelAndHoldAtTime: 0,
  };

  function Param(owner, name, value) {
    this.owner = owner;
    this.name = name;
    this.settled = value;
    this.events = [];
  }
  Object.defineProperty(Param.prototype, 'value', {
    get: function () { return this.settled; },
    set: function (v) { this.settled = v; this.events = []; },
  });
  Object.keys(TIME_ARG_INDEX).forEach(function (method) {
    Param.prototype[method] = function () {
      var args = Array.prototype.slice.call(arguments);
      this.events.push({ method: method, args: args, time: args[TIME_ARG_INDEX[method]] });
      return this;
    };
  });
  Param.prototype.applyTo = function (real, batchStart) {
    var value = this.settled;
    var upcoming = [];
    this.events.forEach(function (event) {
      if (event.time >= batchStart - 1e-6) upcoming.push(event);
      else if (TIME_ARG_INDEX[event.method] === 1 && typeof event.args[0] === 'number') value = event.args[0];
    });
    real.value = value;
    upcoming.forEach(function (event) {
      var args = event.args.slice();
      var index = TIME_ARG_INDEX[event.method];
      args[index] = Math.max(0, args[index] - batchStart);
      try { real[event.method].apply(real, args); } catch (e) {}
    });
  };

  function Node(kind, paramDefaults) {
    this.kind = kind;
    this.outputs = [];
    this.params = {};
    for (var name in paramDefaults) {
      this.params[name] = this[name] = new Param(this, name, paramDefaults[name]);
    }
  }
  Node.prototype.connect = function (target) { this.outputs.push(target); return target; };
  Node.prototype.disconnect = function () { this.outputs = []; };
  Node.prototype.addEventListener = function () {};
  Node.prototype.removeEventListener = function () {};

  var pendingSources = [];
  function Source(kind, paramDefaults) {
    Node.call(this, kind, paramDefaults);
    this.onended = null;
  }
  Source.prototype = Object.create(Node.prototype);
  Source.prototype.start = function (when, offset, duration) {
    this.startAt = Math.max(when || 0, now());
    this.offset = offset || 0;
    this.duration = duration;
    if (pendingSources.length === 0) queueMicrotask(renderPendingSources);
    pendingSources.push(this);
  };
  Source.prototype.stop = function (when) {
    this.stopAt = Math.max(when || 0, now());
  };
  Source.prototype.endTime = function () {
    if (this.stopAt !== undefined) return this.stopAt;
    if (this.kind !== 'bufferSource' || this.loop || !this.buffer) return null;
    var length = this.duration !== undefined ? this.duration : this.buffer.duration - this.offset;
    return this.startAt + length / (this.playbackRate.settled || 1);
  };

  var CREATE = {
    oscillator: function (off, node) {
      var real = off.createOscillator();
      real.type = node.type;
      return real;
    },
    bufferSource: function (off, node) {
      var real = off.createBufferSource();
      real.buffer = node.buffer;
      real.loop = !!node.loop;
      return real;
    },
    gain: function (off) { return off.createGain(); },
    biquadFilter: function (off, node) {
      var real = off.createBiquadFilter();
      real.type = node.type;
      return real;
    },
  };

  function renderPendingSources() {
    var batchStart = now();
    var sources = pendingSources.filter(function (source) { return source.endTime() !== null; });
    pendingSources = [];
    if (sources.length === 0) return;

    var seconds = Math.max.apply(null, sources.map(function (s) { return s.endTime(); })) - batchStart + 0.03;
    seconds = Math.min(MAX_SECONDS, seconds);
    if (!(seconds > 0)) return;

    var off = new OfflineAudioContext(1, Math.ceil(seconds * RATE), RATE);
    var built = new Map();
    function build(node) {
      if (node.kind === 'destination') return off.destination;
      if (built.has(node)) return built.get(node);
      var real = CREATE[node.kind](off, node);
      built.set(node, real);
      for (var name in node.params) node.params[name].applyTo(real[name], batchStart);
      node.outputs.forEach(function (target) {
        try {
          if (target instanceof Param) real.connect(build(target.owner)[target.name]);
          else real.connect(build(target));
        } catch (e) {}
      });
      return real;
    }

    sources.forEach(function (source) {
      var real = build(source);
      var startAt = Math.max(0, source.startAt - batchStart);
      if (source.kind === 'bufferSource') real.start(startAt, source.offset, source.duration);
      else real.start(startAt);
      if (source.stopAt !== undefined) real.stop(Math.max(startAt, source.stopAt - batchStart));
    });

    off.startRendering().then(function (rendered) {
      var samples = rendered.getChannelData(0);
      var peak = 0;
      for (var i = 0; i < samples.length; i++) {
        var magnitude = Math.abs(samples[i]);
        if (magnitude > peak) peak = magnitude;
      }
      stats.lastPeak = peak;
      stats.lastSeconds = seconds;
      if (peak < SILENCE_PEAK) return;
      var url = URL.createObjectURL(encodeWav(samples));
      var audio = new Audio(url);
      var release = function () { URL.revokeObjectURL(url); };
      audio.addEventListener('ended', release);
      audio.addEventListener('error', release);
      audio.play().then(function () { stats.played++; }, release);
    }, function () {});
  }

  function encodeWav(samples) {
    var buffer = new ArrayBuffer(44 + samples.length * 2);
    var view = new DataView(buffer);
    var text = function (offset, value) {
      for (var i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    };
    text(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true);
    view.setUint32(28, RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    for (var i = 0; i < samples.length; i++) {
      var clipped = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, clipped * 32767, true);
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function ElementOutputContext() {
    this.destination = new Node('destination', {});
    this.sampleRate = RATE;
    this.state = 'running';
    this.baseLatency = 0;
  }
  ElementOutputContext.prototype = {
    get currentTime() { return now(); },
    resume: function () { return Promise.resolve(); },
    suspend: function () { return Promise.resolve(); },
    close: function () { return Promise.resolve(); },
    addEventListener: function () {},
    removeEventListener: function () {},
    createOscillator: function () {
      var node = new Source('oscillator', { frequency: 440, detune: 0 });
      node.type = 'sine';
      return node;
    },
    createBufferSource: function () {
      var node = new Source('bufferSource', { playbackRate: 1, detune: 0 });
      node.buffer = null;
      node.loop = false;
      return node;
    },
    createGain: function () { return new Node('gain', { gain: 1 }); },
    createBiquadFilter: function () {
      var node = new Node('biquadFilter', { frequency: 350, detune: 0, Q: 1, gain: 0 });
      node.type = 'lowpass';
      return node;
    },
    createBuffer: function (channels, length, sampleRate) {
      return new AudioBuffer({ numberOfChannels: channels, length: length, sampleRate: sampleRate });
    },
  };
  window.AudioContext = ElementOutputContext;
  if (window.webkitAudioContext) window.webkitAudioContext = ElementOutputContext;

  function resumeNativeContextsOnGesture() {
    // iOS: 무음 스위치가 켜져 있어도 게임 소리가 나도록 오디오 세션을 재생용으로 지정한다.
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
    var contexts = [];
    function Tracked(options) {
      var ctx = options ? new Native(options) : new Native();
      contexts.push(ctx);
      return ctx;
    }
    Tracked.prototype = Native.prototype;
    window.AudioContext = Tracked;
    if (window.webkitAudioContext) window.webkitAudioContext = Tracked;
    function wake() {
      contexts.forEach(function (ctx) {
        if (ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(function () {});
      });
    }
    // iOS는 touchstart가 아니라 touchend·click에서만 소리 재생을 허용한다.
    ['touchend', 'pointerup', 'click', 'keydown'].forEach(function (type) {
      window.addEventListener(type, wake, true);
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) wake(); });
  }
})();
