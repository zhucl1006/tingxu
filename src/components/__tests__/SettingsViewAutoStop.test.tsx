import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SettingsView } from '../views/SettingsView';
import { useMeetingStore } from '../../store/useMeetingStore';
import { DEFAULT_DETECTION_SETTINGS } from '../../types/meeting';

describe('SettingsView - 静音自动停止录音配置 (AC-06 TDD)', () => {
  beforeEach(() => {
    localStorage.clear();
    useMeetingStore.getState().resetMeeting();
    useMeetingStore.setState({
      meetingDetectionSettings: { ...DEFAULT_DETECTION_SETTINGS },
    });
  });

  it('默认勾选静音自动停止录音并高亮 5 分钟档位，严禁提供自由数字输入框', () => {
    render(<SettingsView />);

    const card = screen.getByTestId('settings-page-detection-card-auto-stop');
    expect(card).toBeInTheDocument();

    const checkbox = screen.getByTestId('settings-page-detection-checkbox-auto-stop');
    expect(checkbox).toBeChecked();

    const group = screen.getByTestId('settings-page-detection-group-silence-timeout');
    expect(group).toBeInTheDocument();

    const btn5 = screen.getByTestId('settings-page-detection-btn-timeout-5');
    const btn10 = screen.getByTestId('settings-page-detection-btn-timeout-10');
    const btn15 = screen.getByTestId('settings-page-detection-btn-timeout-15');
    const btn30 = screen.getByTestId('settings-page-detection-btn-timeout-30');

    expect(btn5).toBeEnabled();
    expect(btn5).toHaveAttribute('aria-pressed', 'true');
    expect(btn10).toHaveAttribute('aria-pressed', 'false');
    expect(btn15).toHaveAttribute('aria-pressed', 'false');
    expect(btn30).toHaveAttribute('aria-pressed', 'false');

    // 严禁存在自由数字输入框
    expect(card.querySelector('input[type="number"]')).toBeNull();
  });

  it('关闭开关后四档按钮置灰禁用并展示辅助文案；切换档位应持久化到 Store 与 localStorage', () => {
    render(<SettingsView />);

    // 切换至 15 分钟
    fireEvent.click(screen.getByTestId('settings-page-detection-btn-timeout-15'));
    expect(useMeetingStore.getState().meetingDetectionSettings.autoStopSilenceMinutes).toBe(15);
    const storedAfterSelect = JSON.parse(
      localStorage.getItem('tingxu_meeting_detection_settings') || '{}'
    );
    expect(storedAfterSelect.autoStopSilenceMinutes).toBe(15);

    // 关闭总开关
    fireEvent.click(screen.getByTestId('settings-page-detection-checkbox-auto-stop'));
    expect(useMeetingStore.getState().meetingDetectionSettings.autoStopOnSilence).toBe(false);
    expect(
      screen.getByTestId('settings-page-detection-card-auto-stop')
    ).toHaveTextContent('开启静音自动停止录音后可调整阈值');

    for (const m of [5, 10, 15, 30]) {
      expect(screen.getByTestId(`settings-page-detection-btn-timeout-${m}`)).toBeDisabled();
    }

    const storedAfterDisable = JSON.parse(
      localStorage.getItem('tingxu_meeting_detection_settings') || '{}'
    );
    expect(storedAfterDisable.autoStopOnSilence).toBe(false);
  });
});
