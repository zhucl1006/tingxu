import { describe, it, expect, vi } from 'vitest';
import { SilenceAutoStopMonitor } from '../silenceAutoStopMonitor';

describe('SilenceAutoStopMonitor (TDD)', () => {
  it('静音未达到阈值时不进入倒计时，也不触发自动停止', () => {
    const onCountdownUpdate = vi.fn();
    const onCountdownCancel = vi.fn();
    const onAutoStop = vi.fn();

    const monitor = new SilenceAutoStopMonitor({
      enabled: true,
      silenceMinutes: 5,
      countdownSeconds: 60,
      rmsThreshold: 0.035,
      minSpeechDurationMs: 400,
      nowMs: 1000,
      onCountdownUpdate,
      onCountdownCancel,
      onAutoStop,
    });

    // 4 分 59 秒低电平底噪
    monitor.reportRms(0.01, 1000 + 299_000);
    const snap = monitor.tick(1000 + 299_000);

    expect(snap.phase).toBe('monitoring');
    expect(onCountdownUpdate).not.toHaveBeenCalled();
    expect(onAutoStop).not.toHaveBeenCalled();
  });

  it('连续静音达到阈值后进入倒计时，倒计时归零时仅触发一次 onAutoStop', () => {
    const onCountdownUpdate = vi.fn();
    const onAutoStop = vi.fn();

    const monitor = new SilenceAutoStopMonitor({
      enabled: true,
      silenceMinutes: 5,
      countdownSeconds: 60,
      nowMs: 0,
      onCountdownUpdate,
      onAutoStop,
    });

    // 刚好满 5 分钟（300_000ms）
    const snap1 = monitor.tick(300_000);
    expect(snap1.phase).toBe('countdown');
    expect(snap1.remainingSeconds).toBe(60);
    expect(onCountdownUpdate).toHaveBeenLastCalledWith({
      remainingSeconds: 60,
      totalCountdownSeconds: 60,
      silenceMinutes: 5,
      reason: 'silence',
    });

    // 倒计时过半（330_000ms）
    const snap2 = monitor.tick(330_000);
    expect(snap2.phase).toBe('countdown');
    expect(snap2.remainingSeconds).toBe(30);

    // 倒计时结束（360_000ms）
    const snap3 = monitor.tick(360_000);
    expect(snap3.phase).toBe('triggered');
    expect(snap3.remainingSeconds).toBe(0);
    expect(onAutoStop).toHaveBeenCalledTimes(1);

    // 再次 tick 不会重复触发 onAutoStop
    monitor.tick(365_000);
    expect(onAutoStop).toHaveBeenCalledTimes(1);
  });

  it('单次短促高电平尖峰（如敲键盘）不会误重置静音计时，持续人声才会重置并取消倒计时', () => {
    const onCountdownCancel = vi.fn();
    const onAutoStop = vi.fn();

    const monitor = new SilenceAutoStopMonitor({
      enabled: true,
      silenceMinutes: 5,
      countdownSeconds: 60,
      rmsThreshold: 0.035,
      minSpeechDurationMs: 400,
      nowMs: 0,
      onCountdownCancel,
      onAutoStop,
    });

    // 先进入倒计时
    monitor.tick(300_000);
    expect(monitor.getSnapshot(305_000).phase).toBe('countdown');

    // 单帧短促尖峰（100ms 后回落）不应取消倒计时
    monitor.reportRms(0.2, 305_100);
    monitor.reportRms(0.01, 305_250);
    expect(monitor.tick(306_000).phase).toBe('countdown');
    expect(onCountdownCancel).not.toHaveBeenCalled();

    // 持续有效人声（超过 400ms）应自动取消倒计时并重置静默时长
    monitor.reportRms(0.18, 307_000);
    monitor.reportRms(0.22, 307_250);
    monitor.reportRms(0.19, 307_500);
    const snap = monitor.tick(307_600);
    expect(snap.phase).toBe('monitoring');
    expect(onCountdownCancel).toHaveBeenCalledTimes(1);
    expect(onAutoStop).not.toHaveBeenCalled();
  });

  it('收到 ASR 有效语音文本事件时立即重置静音计时并取消倒计时', () => {
    const onCountdownCancel = vi.fn();

    const monitor = new SilenceAutoStopMonitor({
      enabled: true,
      silenceMinutes: 5,
      countdownSeconds: 60,
      nowMs: 0,
      onCountdownCancel,
    });

    monitor.tick(310_000);
    expect(monitor.getSnapshot(310_000).phase).toBe('countdown');

    monitor.reportSpeechActivity(311_000);
    expect(onCountdownCancel).toHaveBeenCalledTimes(1);
    expect(monitor.tick(312_000).phase).toBe('monitoring');
  });

  it('用户点击继续录音（snooze）会取消倒计时并重新开始计算静音时长', () => {
    const onCountdownCancel = vi.fn();
    const onAutoStop = vi.fn();

    const monitor = new SilenceAutoStopMonitor({
      enabled: true,
      silenceMinutes: 5,
      countdownSeconds: 60,
      nowMs: 0,
      onCountdownCancel,
      onAutoStop,
    });

    monitor.tick(320_000);
    expect(monitor.getSnapshot(320_000).phase).toBe('countdown');

    monitor.snooze(320_000);
    expect(onCountdownCancel).toHaveBeenCalledTimes(1);
    expect(monitor.tick(619_000).phase).toBe('monitoring');
    expect(monitor.tick(620_000).phase).toBe('countdown');
    expect(onAutoStop).not.toHaveBeenCalled();
  });

  it('关闭自动停止开关（enabled: false）时立即取消倒计时且不再触发', () => {
    const onCountdownCancel = vi.fn();
    const onAutoStop = vi.fn();

    const monitor = new SilenceAutoStopMonitor({
      enabled: true,
      silenceMinutes: 5,
      countdownSeconds: 60,
      nowMs: 0,
      onCountdownCancel,
      onAutoStop,
    });

    monitor.tick(310_000);
    expect(monitor.getSnapshot(310_000).phase).toBe('countdown');

    monitor.updateConfig({ enabled: false }, 315_000);
    expect(onCountdownCancel).toHaveBeenCalledTimes(1);

    const snap = monitor.tick(999_000);
    expect(snap.phase).toBe('monitoring');
    expect(onAutoStop).not.toHaveBeenCalled();
  });

  it('暂停状态（paused）期间冻结静默计时，恢复后不会瞬间误触发', () => {
    const onAutoStop = vi.fn();

    const monitor = new SilenceAutoStopMonitor({
      enabled: true,
      silenceMinutes: 5,
      countdownSeconds: 60,
      nowMs: 0,
      onAutoStop,
    });

    // 静音 4 分钟后暂停 10 分钟
    monitor.tick(240_000);
    monitor.setPaused(true, 240_000);
    monitor.tick(840_000);
    expect(monitor.getSnapshot(840_000).phase).toBe('monitoring');

    // 恢复录音后，仍需再静音 1 分钟才进入倒计时
    monitor.setPaused(false, 840_000);
    expect(monitor.tick(899_000).phase).toBe('monitoring');
    expect(monitor.tick(900_000).phase).toBe('countdown');
    expect(onAutoStop).not.toHaveBeenCalled();
  });
});
