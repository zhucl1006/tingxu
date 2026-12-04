import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { InMeetingWorkbench } from '../InMeetingWorkbench';
import { HomeView } from '../views/HomeView';
import { MeetingSummaryView } from '../views/MeetingSummaryView';
import { useMeetingStore } from '../../store/useMeetingStore';
import { DEFAULT_DETECTION_SETTINGS } from '../../types/meeting';

describe('InMeetingWorkbench - 静音自动停止倒计时与归档提示条 (AC-02 TDD)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useMeetingStore.getState().resetMeeting();
    useMeetingStore.setState({
      meetingDetectionSettings: { ...DEFAULT_DETECTION_SETTINGS },
    });
    useMeetingStore.getState().startMeeting('静音提示条测试会');
  });

  it('非倒计时阶段不渲染倒计时提示条；进入 countdown 态时展示剩余秒数与继续/结束按钮', () => {
    const { rerender } = render(<InMeetingWorkbench />);
    expect(screen.queryByTestId('workbench-page-auto-stop-banner-countdown')).not.toBeInTheDocument();

    useMeetingStore.getState().setAutoStopSnapshot({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 48,
      triggerReason: 'silence_timeout',
    });

    rerender(<InMeetingWorkbench />);

    const banner = screen.getByTestId('workbench-page-auto-stop-banner-countdown');
    expect(banner).toBeInTheDocument();

    const remaining = screen.getByTestId('workbench-page-auto-stop-text-remaining');
    expect(remaining).toHaveTextContent('48');
    expect(remaining.className).toContain('tabular-nums');

    expect(screen.getByTestId('workbench-page-auto-stop-btn-keep-recording')).toBeInTheDocument();
    expect(screen.getByTestId('workbench-page-auto-stop-btn-stop-now')).toBeInTheDocument();
  });

  it('点击「继续录音」取消倒计时并保持 RECORDING 状态', () => {
    useMeetingStore.getState().setAutoStopSnapshot({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 32,
      triggerReason: 'silence_timeout',
    });

    render(<InMeetingWorkbench />);
    fireEvent.click(screen.getByTestId('workbench-page-auto-stop-btn-keep-recording'));

    const state = useMeetingStore.getState();
    expect(state.status).toBe('RECORDING');
    expect(state.autoStopState.phase).toBe('monitoring');
    expect(state.autoStopState.countdownRemainingSeconds).toBeNull();
  });

  it('点击「立即结束」触发归档收敛流程', async () => {
    const drainMock = vi.fn().mockResolvedValue('complete');
    useMeetingStore.setState({
      asrSessionDrain: drainMock,
      elapsedSeconds: 120,
    });
    useMeetingStore.getState().addTranscriptSegment({
      id: 'seg-stop-now',
      channel: 'mic',
      speaker: '我',
      text: '确认提前结束本次会议。',
      timestamp: '02:00',
    });
    useMeetingStore.getState().setAutoStopSnapshot({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 15,
      triggerReason: 'silence_timeout',
    });

    render(<InMeetingWorkbench />);
    fireEvent.click(screen.getByTestId('workbench-page-auto-stop-btn-stop-now'));

    await vi.waitFor(() => {
      expect(drainMock).toHaveBeenCalledTimes(1);
      expect(useMeetingStore.getState().status).toBe('ENDED');
    });
  });

  it('自动归档完成后在工作台与归档视图展示温和确认条，且点击「知道了」可关闭', () => {
    useMeetingStore.setState((s) => ({
      autoStopState: {
        ...s.autoStopState,
        lastAutoStoppedNotice: '检测到会议持续静默，已自动停止录音并完成归档',
      },
    }));

    const { unmount } = render(<InMeetingWorkbench />);
    const banner = screen.getByTestId('workbench-page-auto-stop-banner-archived');
    expect(banner).toHaveTextContent('检测到会议持续静默，已自动停止录音并完成归档');

    fireEvent.click(screen.getByTestId('workbench-page-auto-stop-btn-dismiss-archived'));
    expect(useMeetingStore.getState().autoStopState.lastAutoStoppedNotice).toBeNull();
    unmount();

    // 归档视图（MeetingSummaryView）同样支持展示与关闭温和确认条
    useMeetingStore.setState((s) => ({
      status: 'ENDED',
      activeSummaryMeeting: {
        id: 'mtg_archived_1',
        title: '静默归档会议',
        date: '2026-12-04 10:00',
        durationSeconds: 360,
        summary: '自动归档摘要',
        decisionsCount: 0,
        tasksCount: 0,
        speakers: ['我'],
      },
      autoStopState: {
        ...s.autoStopState,
        lastAutoStoppedNotice: '检测到会议持续静默，已自动停止录音并完成归档',
      },
    }));

    const { unmount: unmountSummary } = render(<MeetingSummaryView />);
    expect(screen.getByTestId('workbench-page-auto-stop-banner-archived')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('workbench-page-auto-stop-btn-dismiss-archived'));
    expect(useMeetingStore.getState().autoStopState.lastAutoStoppedNotice).toBeNull();
    unmountSummary();
  });

  it('P2-1：HomeView 中 AutoStopArchivedBanner 置于外层贴顶位置而非 p-6 内边距容器内，并支持正常关闭', () => {
    useMeetingStore.setState((s) => ({
      status: 'IDLE',
      autoStopState: {
        ...s.autoStopState,
        lastAutoStoppedNotice: '检测到会议持续静默，已自动停止录音并完成归档',
      },
    }));

    render(<HomeView />);
    const homeContainer = screen.getByTestId('home-page-container');
    const banner = screen.getByTestId('workbench-page-auto-stop-banner-archived');

    expect(banner.parentElement).toBe(homeContainer);
    expect(homeContainer.className).not.toContain('p-6');

    fireEvent.click(screen.getByTestId('workbench-page-auto-stop-btn-dismiss-archived'));
    expect(useMeetingStore.getState().autoStopState.lastAutoStoppedNotice).toBeNull();
  });
});
