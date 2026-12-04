import { AutoStopPhase, SilenceMonitorSnapshot } from '../types/meeting';

export const DEFAULT_SILENCE_THRESHOLD_MS = 300_000;
export const DEFAULT_COUNTDOWN_DURATION_MS = 60_000;
export const DEFAULT_VOICE_RMS_THRESHOLD = 0.02;
export const DEFAULT_MIN_VOICE_HOLD_MS = 250;
export const DEFAULT_MAX_VOICE_FRAME_GAP_MS = 1_000;

export type AudioRmsChannel = 'mic' | 'system';

interface ChannelVoiceHoldState {
  holdStartMs: number;
  lastSeenMs: number;
}

export interface SilenceAutoStopMonitorOptions {
  enabled?: boolean;
  silenceThresholdMs?: number;
  countdownDurationMs?: number;
  voiceRmsThreshold?: number;
  minVoiceHoldMs?: number;
  maxVoiceFrameGapMs?: number;
}

export interface SilenceAutoStopCallbacks {
  onStateChange: (snapshot: SilenceMonitorSnapshot) => void;
  onCountdownExpired: () => void;
}

/**
 * 过滤空串、纯空白及纯标点/符号事件，仅包含至少 1 个有效文字或字母数字才视为有效发言。
 */
export function isEffectiveTranscriptText(text: string): boolean {
  if (typeof text !== 'string') return false;
  const cleaned = text.trim().replace(/[\s\p{P}\p{S}]+/gu, '');
  return cleaned.length >= 1;
}

/**
 * 纯 TypeScript 静音自动停止状态机（可注入时钟，无 DOM/Store 耦合）。
 */
export class SilenceAutoStopMonitor {
  private enabled: boolean;
  private silenceThresholdMs: number;
  private readonly countdownDurationMs: number;
  private readonly voiceRmsThreshold: number;
  private readonly minVoiceHoldMs: number;
  private readonly maxVoiceFrameGapMs: number;
  private readonly callbacks: SilenceAutoStopCallbacks;

  private isRunning = false;
  private phase: AutoStopPhase = 'idle';
  private silenceStartMs: number | null = null;
  private countdownStartMs: number | null = null;
  private readonly voiceHoldStartByChannel = new Map<AudioRmsChannel, ChannelVoiceHoldState>();
  private lastNowMs = 0;
  private triggerReason: 'silence_timeout' | null = null;

  private lastEmittedPhase: AutoStopPhase = 'idle';
  private lastEmittedCountdownSeconds: number | null = null;
  private lastEmittedTriggerReason: 'silence_timeout' | null = null;

  constructor(
    options: SilenceAutoStopMonitorOptions,
    callbacks: SilenceAutoStopCallbacks
  ) {
    this.enabled = options.enabled ?? true;
    this.silenceThresholdMs = Math.max(1_000, options.silenceThresholdMs ?? DEFAULT_SILENCE_THRESHOLD_MS);
    this.countdownDurationMs = Math.max(1_000, options.countdownDurationMs ?? DEFAULT_COUNTDOWN_DURATION_MS);
    this.voiceRmsThreshold = options.voiceRmsThreshold ?? DEFAULT_VOICE_RMS_THRESHOLD;
    this.minVoiceHoldMs = Math.max(0, options.minVoiceHoldMs ?? DEFAULT_MIN_VOICE_HOLD_MS);
    this.maxVoiceFrameGapMs = Math.max(
      this.minVoiceHoldMs,
      options.maxVoiceFrameGapMs ?? DEFAULT_MAX_VOICE_FRAME_GAP_MS
    );
    this.callbacks = callbacks;
  }

  public start(nowMs: number): void {
    this.isRunning = true;
    this.lastNowMs = nowMs;
    this.clearVoiceHolds();
    this.countdownStartMs = null;
    this.triggerReason = null;

    if (this.enabled) {
      this.phase = 'monitoring';
      this.silenceStartMs = nowMs;
    } else {
      this.phase = 'idle';
      this.silenceStartMs = null;
    }

    this.emitIfChanged();
  }

  public stop(): void {
    this.isRunning = false;
    this.phase = 'idle';
    this.silenceStartMs = null;
    this.countdownStartMs = null;
    this.clearVoiceHolds();
    this.triggerReason = null;
    this.emitIfChanged();
  }

  public reportAudioRms(rms: number, nowMs: number, channel: AudioRmsChannel = 'mic'): void {
    if (!this.isRunning || !this.enabled || this.phase === 'idle' || this.phase === 'stopping') {
      return;
    }
    this.advanceClockAnchor(nowMs);

    if (rms >= this.voiceRmsThreshold) {
      const existing = this.voiceHoldStartByChannel.get(channel);
      if (!existing || nowMs - existing.lastSeenMs > this.maxVoiceFrameGapMs) {
        this.voiceHoldStartByChannel.set(channel, {
          holdStartMs: nowMs,
          lastSeenMs: nowMs,
        });
        if (this.minVoiceHoldMs === 0) {
          this.resetSilenceToMonitoring(nowMs);
        }
        return;
      }

      existing.lastSeenMs = nowMs;
      if (nowMs - existing.holdStartMs >= this.minVoiceHoldMs) {
        this.resetSilenceToMonitoring(nowMs);
      }
    } else {
      this.voiceHoldStartByChannel.delete(channel);
    }
  }

  public reportTranscriptText(text: string, nowMs: number): void {
    if (!this.isRunning || !this.enabled || this.phase === 'idle' || this.phase === 'stopping') {
      return;
    }
    this.advanceClockAnchor(nowMs);

    if (!isEffectiveTranscriptText(text)) {
      return;
    }
    this.resetSilenceToMonitoring(nowMs);
  }

  public tick(nowMs: number): void {
    if (!this.isRunning || !this.enabled || this.phase === 'idle' || this.phase === 'stopping') {
      return;
    }
    this.advanceClockAnchor(nowMs);
    this.evaluatePhase(nowMs);
  }

  public keepRecording(nowMs: number): void {
    if (!this.isRunning || this.phase === 'stopping') {
      return;
    }
    this.advanceClockAnchor(nowMs);
    if (!this.enabled) {
      this.phase = 'idle';
      this.silenceStartMs = null;
      this.countdownStartMs = null;
      this.clearVoiceHolds();
      this.triggerReason = null;
      this.emitIfChanged();
      return;
    }

    this.clearVoiceHolds();
    this.resetSilenceToMonitoring(nowMs);
  }

  public updateConfig(
    patch: { enabled?: boolean; silenceThresholdMs?: number },
    nowMs: number
  ): void {
    this.advanceClockAnchor(nowMs);

    if (typeof patch.silenceThresholdMs === 'number' && Number.isFinite(patch.silenceThresholdMs)) {
      this.silenceThresholdMs = Math.max(1_000, patch.silenceThresholdMs);
    }

    if (typeof patch.enabled === 'boolean' && patch.enabled !== this.enabled) {
      this.enabled = patch.enabled;
      if (!this.enabled) {
        this.phase = 'idle';
        this.silenceStartMs = null;
        this.countdownStartMs = null;
        this.clearVoiceHolds();
        this.triggerReason = null;
        this.emitIfChanged();
        return;
      }

      if (this.isRunning) {
        this.phase = 'monitoring';
        this.silenceStartMs = nowMs;
        this.countdownStartMs = null;
        this.clearVoiceHolds();
        this.triggerReason = null;
        this.emitIfChanged();
        return;
      }
    }

    if (!this.isRunning || !this.enabled || this.phase === 'idle' || this.phase === 'stopping') {
      return;
    }

    const elapsed = this.computeSilenceElapsedMs(this.lastNowMs);
    if (this.phase === 'monitoring' && elapsed >= this.silenceThresholdMs) {
      // 调小阈值后若已超新阈值，平滑进入完整 60s 倒计时，绝不瞬时强切
      this.enterCountdown(nowMs);
    } else if (this.phase === 'countdown' && this.silenceThresholdMs > elapsed) {
      // 调大阈值后若未达新阈值，退出倒计时并保留已累计静默时长继续累计
      this.phase = 'monitoring';
      this.countdownStartMs = null;
      this.triggerReason = null;
      this.emitIfChanged();
    }
  }

  public getSnapshot(): SilenceMonitorSnapshot {
    return {
      phase: this.phase,
      silenceElapsedMs: this.computeSilenceElapsedMs(this.lastNowMs),
      countdownRemainingSeconds: this.computeCountdownRemainingSeconds(this.lastNowMs),
      triggerReason: this.triggerReason,
    };
  }

  private clearVoiceHolds(): void {
    this.voiceHoldStartByChannel.clear();
  }

  private advanceClockAnchor(nowMs: number): void {
    if (nowMs > this.lastNowMs) {
      this.lastNowMs = nowMs;
    }
  }

  private computeSilenceElapsedMs(nowMs: number): number {
    if (
      !this.isRunning ||
      !this.enabled ||
      (this.phase !== 'monitoring' && this.phase !== 'countdown') ||
      this.silenceStartMs === null
    ) {
      return 0;
    }
    return Math.max(0, nowMs - this.silenceStartMs);
  }

  private computeCountdownRemainingSeconds(nowMs: number): number | null {
    if (this.phase !== 'countdown' || this.countdownStartMs === null) {
      return null;
    }
    const remainingMs = this.countdownDurationMs - Math.max(0, nowMs - this.countdownStartMs);
    if (remainingMs <= 0) {
      return null;
    }
    const maxSec = Math.ceil(this.countdownDurationMs / 1000);
    return Math.min(maxSec, Math.max(1, Math.ceil(remainingMs / 1000)));
  }

  private resetSilenceToMonitoring(nowMs: number): void {
    this.phase = 'monitoring';
    this.silenceStartMs = nowMs;
    this.countdownStartMs = null;
    this.triggerReason = null;
    this.emitIfChanged();
  }

  private enterCountdown(nowMs: number): void {
    this.phase = 'countdown';
    this.countdownStartMs = nowMs;
    this.triggerReason = 'silence_timeout';
    this.emitIfChanged();
  }

  private evaluatePhase(nowMs: number): void {
    if (this.phase === 'monitoring') {
      const elapsed = this.computeSilenceElapsedMs(nowMs);
      if (elapsed >= this.silenceThresholdMs) {
        this.enterCountdown(nowMs);
      }
      return;
    }

    if (this.phase === 'countdown' && this.countdownStartMs !== null) {
      const remainingMs = this.countdownDurationMs - Math.max(0, nowMs - this.countdownStartMs);
      if (remainingMs <= 0) {
        this.phase = 'stopping';
        this.countdownStartMs = null;
        this.triggerReason = 'silence_timeout';
        this.emitIfChanged();
        this.callbacks.onCountdownExpired();
        return;
      }
      this.emitIfChanged();
    }
  }

  private emitIfChanged(): void {
    const snapshot = this.getSnapshot();
    if (
      snapshot.phase === this.lastEmittedPhase &&
      snapshot.countdownRemainingSeconds === this.lastEmittedCountdownSeconds &&
      snapshot.triggerReason === this.lastEmittedTriggerReason
    ) {
      return;
    }
    this.lastEmittedPhase = snapshot.phase;
    this.lastEmittedCountdownSeconds = snapshot.countdownRemainingSeconds;
    this.lastEmittedTriggerReason = snapshot.triggerReason;
    this.callbacks.onStateChange(snapshot);
  }
}
