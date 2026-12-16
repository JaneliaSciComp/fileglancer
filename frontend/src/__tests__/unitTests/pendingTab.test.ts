import { describe, it, expect, vi } from 'vitest';
import { failPendingTab, openPendingTab } from '@/utils/pendingTab';

describe('openPendingTab', () => {
  it('shows a message in the tab it opens', () => {
    const doc = document.implementation.createHTMLDocument();
    vi.spyOn(window, 'open').mockReturnValue({
      document: doc
    } as unknown as Window);

    expect(openPendingTab()).not.toBeNull();
    expect(window.open).toHaveBeenCalledWith('', '_blank');
    expect(doc.body.textContent).toContain('Preparing the viewer…');
    expect(doc.title).toContain('Fileglancer');
    // Revealed by a CSS delay, so it works with the opener gone.
    expect(doc.getElementById('slow')?.textContent).toContain(
      'taking longer than expected'
    );
    expect(doc.head.textContent).toContain('#slow');
  });

  it('returns null when the popup is blocked', () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    expect(openPendingTab()).toBeNull();
  });

  it('replaces the loading message with the error', () => {
    const doc = document.implementation.createHTMLDocument();
    vi.spyOn(window, 'open').mockReturnValue({
      document: doc
    } as unknown as Window);
    const tab = openPendingTab();

    failPendingTab(tab, 'No layers');
    expect(doc.body.textContent).toContain("Couldn't open the viewer");
    expect(doc.body.textContent).toContain('No layers');
    expect(doc.body.textContent).not.toContain('Preparing the viewer');
    expect(doc.body.textContent).not.toContain('keep this tab open');
  });

  it('leaves a closed or missing tab alone', () => {
    const doc = document.implementation.createHTMLDocument();
    failPendingTab({ closed: true, document: doc } as unknown as Window, 'x');
    failPendingTab(null, 'x');
    expect(doc.body.textContent).toBe('');
  });

  it('does not throw when the tab went to another origin', () => {
    const tab = {
      closed: false,
      get document(): Document {
        throw new DOMException('cross-origin', 'SecurityError');
      }
    } as unknown as Window;
    expect(() => failPendingTab(tab, 'x')).not.toThrow();
  });
});
