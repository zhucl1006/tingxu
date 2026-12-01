import { AutoStopCountdownState } from '../types/meeting';

export type SilenceAutoStopPhase = 'monitoring' | 'countdown' | 'triggered';

export interface SilenceAutoStopSnapshot {
  phase: SilenceAutoStopPhase;
  silentMs: number;
  remainingSeconds: number;
}

export interface SilenceAutoStopOptions {
  enabled?: boolean;
  silenceMinutes?: number;
  countdownSeconds?: number;
  rmsThreshold?: number;
  minSpeechDurationMs?: number;
  nowMs?: number;
  onCountdownUpdate?: (countdown: AutoStopCountdownState) => void;
  onCountdownCancel?: () => void;
  onAutoStop?: () => void;
}

const DEFAULT_SILENCE_MINUTES = 5;
const DEFAULT_COUNTDOWN_SECONDS = 60;
const DEFAULT_RMS_THRESHOLD = 0.035;
const DEFAULT_MIN_SPEECH_DURATION_MS = 400;

/**
 * 听序（Tingxu）— 会中连续静音自动停止监测器（SilenceAutoStopMonitor）
 *
 * 结合音频 RMS 电平（需持续超过 minSpeechDurationMs 防单帧噪音尖峰）与 ASR 语音事件，
 * 在持续静默达到用户配置阈值后进入倒计时提醒，归零时仅触发一次自动结束回调。
 */
export class SilenceAutoStopMonitor {
  private enabled: boolean;
  private silenceMinutes: number;
  private countdownSeconds: number;
  private rmsThreshold: number;
  private minSpeechDurationMs: number;

  private phase: SilenceAutoStopPhase = 'monitoring';
  private lastActivityAt: number;
  private speechStreakStartAt: number | null = null;
  private countdownStartedAt: number | null = null;
  private lastReportedRemaining: number | null = null;
  private paused: boolean = false;
  private pausedAt: number | null = null;

  private readonly onCountdownUpdate?: (countdown: AutoStopCountdownState) => void;
  private readonly onCountdownCancel?: () => void;
  private readonly onAutoStop?: () => void;

  constructor(options: SilenceAutoStopOptions = {}) {
    const now = options.nowMs ?? Date.now();
    this.enabled = options.enabled ?? true;
    this.silenceMinutes = this.normalizeMinutes(options.silenceMinutes ?? DEFAULT_SILENCE_MINUTES);
    this.countdownSeconds = Math.max(5, Math.floor(options.countdownSeconds ?? DEFAULT_COUNTDOWN_SECONDS));
    this.rmsThreshold = options.rmsThreshold ?? DEFAULT_RMS_THRESHOLD;
    this.minSpeechDurationMs = Math.max(0, options.minSpeechDurationMs ?? DEFAULT_MIN_SPEECH_DURATION_MS);
    this.lastActivityAt = now;
    this.onCountdownUpdate = options.onCountdownUpdate;
    this.onCountdownCancel = options.onCountdownCancel;
    this.onAutoStop = options.onAutoStop;
  }

  private normalizeMinutes(minutes: number): number {
    if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_SILENCE_MINUTES;
    return Math.max(1, Math.min(60, Math.floor(minutes)));
  }

  private get silenceTimeoutMs(): number {
    return this.silenceMinutes * 60 * 1000;
  }

  public updateConfig(
    config: Partial<Pick<SilenceAutoStopOptions, 'enabled' | 'silenceMinutes' | 'countdownSeconds' | 'rmsThreshold' | 'minSpeechDurationMs'>>,
    nowMs: number = Date.now()
  ): void {
    const wasInCountdown = this.phase === 'countdown';
    if (typeof config.enabled === 'boolean') {
      this.enabled = config.enabled;
    }
    if (typeof config.silenceMinutes === 'number') {
      this.silenceMinutes = this.normalizeMinutes(config.silenceMinutes);
    }
    if (typeof config.countdownSeconds === 'number') {
      this.countdownSeconds = Math.max(5, Math.floor(config.countdownSeconds));
    }
    if (typeof config.rmsThreshold === 'number') {
      this.rmsThreshold = config.rmsThreshold;
    }
    if (typeof config.minSpeechDurationMs === 'number') {
      this.minSpeechDurationMs = Math.max(0, config.minSpeechDurationMs);
    }

    if (!this.enabled) {
      this.phase = 'monitoring';
      this.countdownStartedAt = null;
      this.lastReportedRemaining = null;
      this.speechStreakStartAt = null;
      if (wasInCountdown) {
        this.onCountdownCancel?.();
      }
      return;
    }

    // 若用户调大了静音阈值，且当前累计静音未超过新阈值，则退出倒计时
    if (wasInCountdown && this.getSilentMs(nowMs) < this.silenceTimeoutMs) {
      this.phase = 'monitoring';
      this.countdownStartedAt = null;
      this.lastReportedRemaining = null;
      this.onCountdownCancel?.();
    }
  }

  public setPaused(paused: boolean, nowMs: number = Date.now()): void {
    if (this.paused === paused) return;
    if (paused) {
      this.paused = true;
      this.pausedAt = nowMs;
      this.speechStreakStartAt = null;
      if (this.phase === 'countdown') {
        this.phase = 'monitoring';
        this.countdownStartedAt = null;
        this.lastReportedRemaining = null;
        this.onCountdownCancel?.();
      }
    } else {
      const pauseDuration = this.pausedAt !== null ? Math.max(0, nowMs - this.pausedAt) : 0;
      this.lastActivityAt += pauseDuration;
      this.paused = false;
      this.pausedAt = null;
    }
  }

  public reportRms(rms: number, nowMs: number = Date.now()): void {
    if (!this.enabled || this.paused || this.phase === 'triggered') return;

    if (rms >= this.rmsThreshold) {
      if (this.speechStreakStartAt === null) {
        this.speechStreakStartAt = nowMs;
      }
      if (nowMs - this.speechStreakStartAt >= this.minSpeechDurationMs) {
        this.markActivity(nowMs);
      }
    } else {
      this.speechStreakStartAt = null;
    }
  }

  public reportSpeechActivity(nowMs: number = Date.now()): void {
    if (!this.enabled || this.paused || this.phase === 'triggered') return;
    this.markActivity(nowMs);
  }

  public snooze(nowMs: number = Date.now()): void {
    if (this.phase === 'triggered') return;
    this.markActivity(nowMs);
  }

  public reset(nowMs: number = Date.now()): void {
    const wasInCountdown = this.phase === 'countdown';
    this.phase = 'monitoring';
    this.lastActivityAt = nowMs;
    this.speechStreakStartAt = null;
    this.countdownStartedAt = null;
    this.lastReportedRemaining = null;
    this.paused = false;
    this.pausedAt = null;
    if (wasInCountdown) {
      this.onCountdownCancel?.();
    }
  }

  private markActivity(nowMs: number): void {
    const wasInCountdown = this.phase === 'countdown';
    this.lastActivityAt = nowMs;
    this.phase = 'monitoring';
    this.countdownStartedAt = null;
    this.lastReportedRemaining = null;
    if (wasInCountdown) {
      this.onCountdownCancel?.();
    }
  }

  private getSilentMs(nowMs: number): number {
    const effectiveNow = this.paused && this.pausedAt !== null ? this.pausedAt : nowMs;
    return Math.max(0, effectiveNow - this.lastActivityAt);
  }

  public getSnapshot(nowMs: number = Date.now()): SilenceAutoStopSnapshot {
    const silentMs = this.getSilentMs(nowMs);
    if (this.phase === 'triggered') {
      return { phase: 'triggered', silentMs, remainingSeconds: 0 };
    }
    if (this.phase === 'countdown' && this.countdownStartedAt !== null) {
      const elapsedSec = Math.floor(Math.max(0, nowMs - this.countdownStartedAt) / 1000);
      const remaining = Math.max(0, this.countdownSeconds - elapsedSec);
      return { phase: 'countdown', silentMs, remainingSeconds: remaining };
    }
    return { phase: 'monitoring', silentMs, remainingSeconds: this.countdownSeconds };
  }

  public tick(nowMs: number = Date.now()): SilenceAutoStopSnapshot {
    if (!this.enabled || this.paused || this.phase === 'triggered') {
      return this.getSnapshot(nowMs);
    }

    const silentMs = this.getSilentMs(nowMs);

    if (this.phase === 'monitoring') {
      if (silentMs >= this.silenceTimeoutMs) {
        this.phase = 'countdown';
        this.countdownStartedAt = nowMs;
        this.lastReportedRemaining = this.countdownSeconds;
        this.onCountdownUpdate?.({
          remainingSeconds: this.countdownSeconds,
          totalCountdownSeconds: this.countdownSeconds,
          silenceMinutes: this.silenceMinutes,
          reason: 'silence',
        });
        return {
          phase: 'countdown',
          silentMs,
          remainingSeconds: this.countdownSeconds,
        };
      }
      return {
        phase: 'monitoring',
        silentMs,
        remainingSeconds: this.countdownSeconds,
      };
    }

    // phase === 'countdown'
    const startedAt = this.countdownStartedAt ?? nowMs;
    const elapsedSec = Math.floor(Math.max(0, nowMs - startedAt) / 1000);
    const remaining = Math.max(0, this.countdownSeconds - elapsedSec);

    if (remaining <= 0) {
      this.phase = 'triggered';
      this.lastReportedRemaining = 0;
      this.onAutoStop?.();
      return {
        phase: 'triggered',
        silentMs,
        remainingSeconds: 0,
      };
    }

    if (remaining !== this.lastReportedRemaining) {
      this.lastReportedRemaining = remaining;
      this.onCountdownUpdate?.({
        remainingSeconds: remaining,
        totalCountdownSeconds: this.countdownSeconds,
        silenceMinutes: this.silenceMinutes,
        reason: 'silence',
      });
    }

    return {
      phase: 'countdown',
      silentMs,
      remainingSeconds: remaining,
    };
  }
}
