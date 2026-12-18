import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import FileCreationOptions from '@/components/ui/PreferencesPage/FileCreationOptions';

const prefs = vi.hoisted(() => ({
  createPolicy: null as 'group-writable' | null,
  updateCreatePolicy: vi.fn(async () => ({ success: true, data: undefined }))
}));

vi.mock('@/contexts/PreferencesContext', () => ({
  usePreferencesContext: () => prefs
}));

const groupWritable = () =>
  screen.getByLabelText('Make files and folders I create group-writable');

describe('FileCreationOptions', () => {
  beforeEach(() => {
    prefs.updateCreatePolicy.mockClear();
  });

  it('is off by default and writes the policy when switched on', async () => {
    prefs.createPolicy = null;
    render(<FileCreationOptions />);
    expect(groupWritable()).not.toBeChecked();
    await userEvent.click(groupWritable());
    expect(prefs.updateCreatePolicy).toHaveBeenCalledWith('group-writable');
  });

  it('explains where the setting applies and what it leaves alone', () => {
    render(<FileCreationOptions />);
    const help = screen.getByText(/home directory/i);
    expect(help).toHaveTextContent(/web interface/i);
    expect(help).toHaveTextContent(/existing files and folders/i);
    expect(help).toHaveTextContent(/primary group/i);
  });

  it('is on when the policy is stored and clears it when switched off', async () => {
    prefs.createPolicy = 'group-writable';
    render(<FileCreationOptions />);
    expect(groupWritable()).toBeChecked();
    await userEvent.click(groupWritable());
    expect(prefs.updateCreatePolicy).toHaveBeenCalledWith(null);
  });
});
