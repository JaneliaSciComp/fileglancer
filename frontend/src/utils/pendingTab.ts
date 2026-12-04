// The tab is about:blank, so the app's stylesheet isn't there: these mirror
// the theme colors in tailwind.config.js (background, foreground, primary,
// and the navbar wordmark's gradient end).
const LIGHT = {
  background: '#FFFFFF',
  foreground: '#4B5563',
  primary: '#058d96',
  gradientEnd: '#6D28D9'
};
const DARK = {
  background: '#111827',
  foreground: '#D1D5DB',
  primary: '#45bcc4',
  gradientEnd: '#DDD6FE'
};

// Preparing a viewer normally takes a few seconds.
const SLOW_AFTER_SECONDS = 15;

/**
 * Opens a tab to navigate once its URL is known. Call it synchronously in the
 * click handler: a popup opened after the click's user activation expires is
 * blocked. The tab shows a Fileglancer-branded loading page meanwhile, so a
 * slow wait doesn't look like a broken blank page. Returns null if the popup
 * was blocked.
 * No 'noopener': it makes window.open return null, which reads as blocked.
 */
export function openPendingTab(): Window | null {
  const tab = window.open('', '_blank');
  if (tab) {
    const doc = tab.document;
    const theme = document.documentElement.classList.contains('dark')
      ? DARK
      : LIGHT;
    const logoUrl = new URL('/logo.svg', window.location.origin).href;

    doc.documentElement.lang = 'en';
    doc.title = 'Preparing the viewer… - Fileglancer';
    const icon = doc.createElement('link');
    icon.rel = 'icon';
    icon.href = logoUrl;
    doc.head.append(icon);
    const style = doc.createElement('style');
    style.textContent = `
      body {
        margin: 0; height: 100vh; display: flex; flex-direction: column;
        gap: 1rem; align-items: center; justify-content: center;
        font-family: Inter, system-ui, sans-serif;
        background: ${theme.background}; color: ${theme.foreground};
      }
      img { height: 96px; animation: pulse 1.5s ease-in-out infinite; }
      h1 {
        margin: 0; font-size: 1.5rem; font-weight: 600;
        background: linear-gradient(to right, ${theme.primary}, ${theme.gradientEnd});
        -webkit-background-clip: text; background-clip: text; color: transparent;
      }
      p { margin: 0; }
      p:empty { display: none; }
      .failed img { animation: none; }
      /* Shown by CSS, not a timer in this tab's opener: it must still appear
         when the opener was closed or reloaded and can no longer reach us. */
      /* Takes no room until revealed (the negative margin cancels the gap),
         so the rest stays centered. */
      #slow {
        visibility: hidden; height: 0; margin-top: -1rem;
        animation: reveal 0s ${SLOW_AFTER_SECONDS}s forwards;
      }
      .failed #slow { display: none; }
      @keyframes reveal { to { visibility: visible; height: auto; margin-top: 0; } }
      @keyframes pulse { 50% { opacity: 0.4; } }
      @media (prefers-reduced-motion: reduce) { img { animation: none; } }
    `;
    doc.head.append(style);

    const logo = doc.createElement('img');
    logo.src = logoUrl;
    logo.alt = '';
    const wordmark = doc.createElement('h1');
    wordmark.textContent = 'Fileglancer';
    const status = doc.createElement('p');
    status.id = 'status';
    status.textContent = 'Preparing the viewer…';
    const note = doc.createElement('p');
    note.id = 'note';
    note.textContent =
      'This can take a few seconds. Please keep this tab open.';
    const hint = doc.createElement('p');
    hint.id = 'hint';
    const slow = doc.createElement('p');
    slow.id = 'slow';
    slow.textContent =
      'This is taking longer than expected. If nothing happens, close this tab and try again.';
    doc.body.append(logo, wordmark, status, note, hint, slow);
  }
  return tab;
}

/**
 * Shows why the viewer didn't open in a tab from openPendingTab, in place of
 * its loading message. The user is looking at that tab, not at the toast in
 * the one they clicked in. Does nothing if the tab is missing or closed.
 * Never throws.
 */
export function failPendingTab(
  tab: Window | null | undefined,
  message: string
) {
  if (!tab || tab.closed) {
    return;
  }
  try {
    const doc = tab.document;
    const setText = (id: string, text: string) => {
      const el = doc.getElementById(id);
      if (el) {
        el.textContent = text;
      }
    };
    doc.title = "Couldn't open the viewer - Fileglancer";
    doc.body.classList.add('failed');
    setText('status', "Couldn't open the viewer");
    setText('note', message);
    setText('hint', 'You can close this tab and try again.');
  } catch {
    // The user navigated the tab to another origin: its document is out of
    // reach, and the caller's toast still reports the failure.
  }
}
