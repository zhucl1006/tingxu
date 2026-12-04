import { describe, it, expect, vi } from 'vitest';
import {
  SilenceAutoStopMonitor,
  isEffectiveTranscriptText,
} from '../silenceAutoStopMonitor';

describe('isEffectiveTranscriptText', () => {
  it('空串、纯空白与纯标点符号不视为有效发言', () => {
    expect(isEffectiveTranscriptText('')).toBe(false);
    expect(isEffectiveTranscriptText('   \n\t  ')).toBe(false);
    expect(isEffectiveTranscriptText('...')).toBe(false);
    expect(isEffectiveTranscriptText('。。。？！，—')).toBe(false);
    expect(isEffectiveTranscriptText('!@#$%^&*()_+-=')).toBe(false);
  });

  it('包含至少 1 个有效文字或字母数字时返回 true', () => {
    expect(isEffectiveTranscriptText('好')).toBe(true);
    expect(isEffectiveTranscriptText('  嗯。  ')).toBe(true);
    expect(isEffectiveTranscriptText('OK!')).toBe(true);
    expect(isEffectiveTranscriptText('1')).toBe(true);
  });
});

describe('SilenceAutoStopMonitor (AC-01, AC-03, AC-06 TDD)', () => {
  it('AC-01：持续静音达到默认 5 分钟阈值时进入 60s 倒计时，并逐秒递减直至归零触发回调', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor({}, { onStateChange, onCountdownExpired });

    monitor.start(0);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });

    // 4 分 59 秒时仍处于 monitoring
    monitor.tick(299_000);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(299_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 到达 300_000ms (5 分钟) 平滑进入 60s 倒计时
    monitor.tick(300_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 60,
      triggerReason: 'silence_timeout',
    });

    // 推进 1 秒 -> 59s
    monitor.tick(301_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(59);
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 推进到 59 秒 -> 1s
    monitor.tick(359_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(1);
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 到达 360_000ms -> 倒计时归零，进入 stopping 并触发一次 onCountdownExpired
    monitor.tick(360_000);
    expect(monitor.getSnapshot().phase).toBe('stopping');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();
    expect(onCountdownExpired).toHaveBeenCalledTimes(1);

    // 再次 tick 不重复触发 onCountdownExpired
    monitor.tick(361_000);
    expect(onCountdownExpired).toHaveBeenCalledTimes(1);
  });

  it('过滤 < 250ms 的单帧或瞬态敲击毛刺，仅连续 >= 250ms 超过 voiceRmsThreshold 才重置静默', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor(
      { silenceThresholdMs: 300_000, voiceRmsThreshold: 0.02, minVoiceHoldMs: 250 },
      { onStateChange, onCountdownExpired }
    );

    monitor.start(0);
    monitor.tick(200_000);

    // 瞬态毛刺：0.08 仅持续 150ms 后回落
    monitor.reportAudioRms(0.08, 200_000);
    monitor.reportAudioRms(0.08, 200_150);
    monitor.reportAudioRms(0.005, 200_200);
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(200_200);

    // 连续有效人声：>= 250ms 超过 0.02
    monitor.reportAudioRms(0.05, 210_000);
    monitor.reportAudioRms(0.05, 210_120);
    monitor.reportAudioRms(0.05, 210_250);
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(0);

    // 到 300_000ms 时因为已在 210_250ms 重置，累计仅 89_750ms，不进入倒计时
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(89_750);
  });

  it('AC-03：倒计时期间检测到有效人声 (>=250ms) 或有效转写立即自愈退回 monitoring', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor({}, { onStateChange, onCountdownExpired });

    monitor.start(0);
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(60);

    // 1. 纯标点或空转写不取消倒计时
    monitor.reportTranscriptText('...', 310_000);
    monitor.reportTranscriptText('   ', 311_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    // 2. 有效转写 (INTERIM/FINAL) 立即取消倒计时并重置静默
    monitor.reportTranscriptText('大家继续看下一个议题', 315_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 再次静默 300_000ms 进入第二次倒计时，再由人声自愈
    monitor.tick(615_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    monitor.reportAudioRms(0.04, 620_000);
    monitor.reportAudioRms(0.04, 620_250);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(0);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();
  });

  it('keepRecording 立即退出倒计时并从 0 重新累计', () => {
    const monitor = new SilenceAutoStopMonitor(
      {},
      { onStateChange: vi.fn(), onCountdownExpired: vi.fn() }
    );
    monitor.start(0);
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    monitor.keepRecording(320_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });
  });

  it('AC-06：录音中热切换规则 — 开关关闭、开关打开、调大阈值与调小阈值边界', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor(
      { enabled: true, silenceThresholdMs: 900_000 }, // 15 分钟
      { onStateChange, onCountdownExpired }
    );

    monitor.start(0);
    monitor.tick(400_000); // 已静默 400s (> 5 分钟)
    expect(monitor.getSnapshot().phase).toBe('monitoring');

    // 1. 调小阈值 (15m -> 5m)：已超过新阈值时平滑进入完整 60s 倒计时，绝不瞬时强切
    monitor.updateConfig({ silenceThresholdMs: 300_000 }, 400_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(60);
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 推进 20s -> 剩余 40s，累计静默 420s
    monitor.tick(420_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(40);

    // 2. 倒计时中再次调小（无更大变化）维持现有倒计时
    monitor.updateConfig({ silenceThresholdMs: 300_000 }, 420_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(40);

    // 3. 调大阈值 (5m -> 15m)：新阈值 900s > 已累计 420s，立即退出倒计时回到 monitoring 并保留已累计时长
    monitor.updateConfig({ silenceThresholdMs: 900_000 }, 420_000);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(420_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();

    // 4. 录音中关闭开关：立即停止计时与倒计时，phase -> idle
    monitor.updateConfig({ enabled: false }, 430_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'idle',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });

    // 关闭期间 tick 不累计
    monitor.tick(1_500_000);
    expect(monitor.getSnapshot().phase).toBe('idle');

    // 5. 录音中重新开启开关：从 0 重新开始累计
    monitor.updateConfig({ enabled: true }, 1_500_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });
  });

  it('高频 RMS 回调在监控期内不重复触发 onStateChange，避免不必要状态广播', () => {
    const onStateChange = vi.fn();
    const monitor = new SilenceAutoStopMonitor(
      {},
      { onStateChange, onCountdownExpired: vi.fn() }
    );

    monitor.start(0);
    expect(onStateChange).toHaveBeenCalledTimes(1); // idle -> monitoring

    for (let t = 50; t <= 10_000; t += 50) {
      monitor.reportAudioRms(0.001, t);
    }
    for (let s = 1000; s <= 10_000; s += 1000) {
      monitor.tick(s);
    }

    // 整个 monitoring 期间未发生 phase 或 countdownRemainingSeconds 变化
    expect(onStateChange).toHaveBeenCalledTimes(1);
  });
});
