import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useMeetingStore, loadStoredDetectionSettings } from '../useMeetingStore';
import { DEFAULT_DETECTION_SETTINGS } from '../../types/meeting';

describe('useMeetingStore - 静音自动停止状态与归档联动 (AC-04, AC-05, AC-06 TDD)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    useMeetingStore.getState().resetMeeting();
    useMeetingStore.setState({
      historyMeetings: [],
      activeSummaryMeeting: null,
      meetingDetectionSettings: { ...DEFAULT_DETECTION_SETTINGS },
    });
  });

  it('AC-06：旧版 localStorage 缺少新字段或含非法分钟数时，向后兼容并回退默认 5 分钟与开启', async () => {
    localStorage.setItem(
      'tingxu_meeting_detection_settings',
      JSON.stringify({ enabled: false, floatingWidget: false })
    );
    expect(loadStoredDetectionSettings()).toEqual({
      enabled: false,
      floatingWidget: false,
      autoStopOnSilence: true,
      autoStopSilenceMinutes: 5,
    });

    localStorage.setItem(
      'tingxu_meeting_detection_settings',
      JSON.stringify({ enabled: true, floatingWidget: true, autoStopOnSilence: 'yes', autoStopSilenceMinutes: 7 })
    );
    expect(loadStoredDetectionSettings()).toEqual({
      enabled: true,
      floatingWidget: true,
      autoStopOnSilence: true,
      autoStopSilenceMinutes: 5,
    });

    await useMeetingStore.getState().updateMeetingDetectionSettings({
      autoStopSilenceMinutes: 999 as any,
    });
    expect(useMeetingStore.getState().meetingDetectionSettings.autoStopSilenceMinutes).toBe(5);

    await useMeetingStore.getState().updateMeetingDetectionSettings({
      autoStopSilenceMinutes: 15,
      autoStopOnSilence: false,
    });
    const stored = JSON.parse(localStorage.getItem('tingxu_meeting_detection_settings') || '{}');
    expect(stored.autoStopOnSilence).toBe(false);
    expect(stored.autoStopSilenceMinutes).toBe(15);
  });

  it('AC-04：倒计时归零自动触发排空、封盘、生成纪要与归档，并写入温和提示文案', async () => {
    const drainMock = vi.fn().mockResolvedValue('complete');
    useMeetingStore.getState().startMeeting('静默自动归档测试');
    useMeetingStore.setState({
      asrSessionDrain: drainMock,
      elapsedSeconds: 360,
    });
    useMeetingStore.getState().addTranscriptSegment({
      id: 'seg-1',
      channel: 'mic',
      speaker: '参会发言',
      text: '今天讨论的核心架构方案已定稿。',
      timestamp: '00:10',
    });

    // 进入倒计时态
    useMeetingStore.getState().setAutoStopSnapshot({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 1,
      triggerReason: 'silence_timeout',
    });

    await useMeetingStore.getState().triggerAutoStopEndMeeting();

    const state = useMeetingStore.getState();
    expect(drainMock).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('ENDED');
    expect(state.historyMeetings).toHaveLength(1);
    expect(state.autoStopState.phase).toBe('idle');
    expect(state.autoStopState.countdownRemainingSeconds).toBeNull();
    expect(state.autoStopState.lastAutoStoppedNotice).toBe(
      '检测到会议持续静默，已自动停止录音并完成归档'
    );

    // 可手动关闭提示
    state.dismissAutoStoppedNotice();
    expect(useMeetingStore.getState().autoStopState.lastAutoStoppedNotice).toBeNull();

    // 开启新会议自动清空上一场遗留提示
    useMeetingStore.setState((s) => ({
      autoStopState: {
        ...s.autoStopState,
        lastAutoStoppedNotice: '检测到会议持续静默，已自动停止录音并完成归档',
      },
    }));
    useMeetingStore.getState().startMeeting('下一场会议');
    expect(useMeetingStore.getState().autoStopState.lastAutoStoppedNotice).toBeNull();
  });

  it('AC-04：倒计时归零与手动点击结束会议并发触发时，严格只执行 1 次排空与归档', async () => {
    const drainMock = vi.fn().mockImplementation(
      () =>
        new Promise<'complete'>((resolve) => {
          setTimeout(() => resolve('complete'), 20);
        })
    );
    useMeetingStore.getState().startMeeting('并发幂等验证会议');
    useMeetingStore.setState({
      asrSessionDrain: drainMock,
      elapsedSeconds: 360,
    });
    useMeetingStore.getState().addTranscriptSegment({
      id: 'seg-concurrent',
      channel: 'mic',
      speaker: '我',
      text: '并发归档测试语句。',
      timestamp: '00:05',
    });
    useMeetingStore.getState().setAutoStopSnapshot({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 1,
      triggerReason: 'silence_timeout',
    });

    await Promise.all([
      useMeetingStore.getState().triggerAutoStopEndMeeting(),
      useMeetingStore.getState().endMeeting(),
      useMeetingStore.getState().confirmAutoStopNow(),
    ]);

    expect(drainMock).toHaveBeenCalledTimes(1);
    expect(useMeetingStore.getState().historyMeetings).toHaveLength(1);
  });

  it('AC-05：PAUSED 状态彻底隔离自动停止，pauseMeeting 清零倒计时且非 RECORDING 拒收非 idle 快照', async () => {
    useMeetingStore.getState().startMeeting('暂停隔离验证');
    useMeetingStore.getState().setAutoStopSnapshot({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 25,
      triggerReason: 'silence_timeout',
    });

    await useMeetingStore.getState().pauseMeeting();
    expect(useMeetingStore.getState().status).toBe('PAUSED');
    expect(useMeetingStore.getState().autoStopState.phase).toBe('idle');
    expect(useMeetingStore.getState().autoStopState.silenceElapsedMs).toBe(0);
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBeNull();

    // PAUSED 态拒收非 idle 快照，且不触发自动归档
    useMeetingStore.getState().setAutoStopSnapshot({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 10,
      triggerReason: 'silence_timeout',
    });
    expect(useMeetingStore.getState().autoStopState.phase).toBe('idle');

    await useMeetingStore.getState().triggerAutoStopEndMeeting();
    expect(useMeetingStore.getState().status).toBe('PAUSED');
    expect(useMeetingStore.getState().historyMeetings).toHaveLength(0);

    // 恢复录音回到 RECORDING
    useMeetingStore.getState().resumeMeeting();
    expect(useMeetingStore.getState().status).toBe('RECORDING');
  });
});
