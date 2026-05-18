/**
 * modal.js
 * Renders and manages the reflection modal overlay.
 * Depends on: nothing (standalone DOM module).
 * Consumed by: content.js
 */

const ReflectModal = (() => {
  const PROMPTS = [
    'What did you learn from this video?',
    "What's your take on the main argument?",
    'Do you agree or disagree — and why?',
    'How does this connect to something you already know?',
    "What's one thing you'll actually remember?",
    'What question does this video leave you with?',
    'Would you recommend this? To whom, and why?',
    'What surprised you most?',
  ];

  const MIN_CHARS = 20;
  const SKIP_DELAY_SECONDS = 3;

  let _overlay = null;
  let _skipTimer = null;

  /**
   * Show the reflection modal.
   * @param {object} opts
   * @param {string} opts.title      - video title
   * @param {string} opts.url        - current page URL
   * @param {function} opts.onSubmit - called with (reflectionText)
   * @param {function} opts.onSkip   - called with no args
   */
  function show({ title, url, onSubmit, onSkip }) {
    if (_overlay) return; // guard: only one modal at a time

    const prompt = PROMPTS[Math.floor(Math.random() * PROMPTS.length)];

    _overlay = document.createElement('div');
    _overlay.id = 'reflecttube-overlay';
    _overlay.innerHTML = `
      <div id="reflecttube-modal" role="dialog" aria-modal="true" aria-label="ReflectTube">
        <div id="reflecttube-header">
          <span id="reflecttube-brand">ReflectTube</span>
        </div>
        <div id="reflecttube-video-title">${_escapeHtml(title)}</div>
        <div id="reflecttube-prompt">${_escapeHtml(prompt)}</div>
        <textarea
          id="reflecttube-textarea"
          placeholder="Write your reflection here… (at least ${MIN_CHARS} characters)"
          maxlength="2000"
          aria-label="Your reflection"
        ></textarea>
        <div id="reflecttube-counter">0 / 2000</div>
        <div id="reflecttube-actions">
          <button id="reflecttube-skip-btn" disabled aria-label="Skip (wait ${SKIP_DELAY_SECONDS} seconds)">
            Skip (${SKIP_DELAY_SECONDS})
          </button>
          <button id="reflecttube-submit-btn" disabled aria-label="Save reflection">
            Save Reflection
          </button>
        </div>
        <div id="reflecttube-hint">Prompts are just inspiration — write whatever is on your mind.</div>
      </div>
    `;

    document.body.appendChild(_overlay);

    const textarea   = document.getElementById('reflecttube-textarea');
    const submitBtn  = document.getElementById('reflecttube-submit-btn');
    const skipBtn    = document.getElementById('reflecttube-skip-btn');
    const counter    = document.getElementById('reflecttube-counter');

    // --- Character counter + submit gate ---
    textarea.addEventListener('input', () => {
      const len = textarea.value.length;
      counter.textContent = `${len} / 2000`;
      submitBtn.disabled = len < MIN_CHARS;
      counter.style.color =
        len === 0         ? '#9ca3af' :
        len < MIN_CHARS   ? '#f59e0b' :
                            '#10b981';
    });

    // --- Skip countdown ---
    let secondsLeft = SKIP_DELAY_SECONDS;
    _skipTimer = setInterval(() => {
      secondsLeft -= 1;
      if (secondsLeft <= 0) {
        clearInterval(_skipTimer);
        _skipTimer = null;
        skipBtn.disabled = false;
        skipBtn.textContent = 'Skip';
        skipBtn.setAttribute('aria-label', 'Skip reflection');
      } else {
        skipBtn.textContent = `Skip (${secondsLeft})`;
      }
    }, 1000);

    // --- Submit ---
    submitBtn.addEventListener('click', () => {
      const text = textarea.value.trim();
      if (text.length >= MIN_CHARS) {
        hide();
        onSubmit(text);
      }
    });

    // --- Skip (only active after countdown) ---
    skipBtn.addEventListener('click', () => {
      if (!skipBtn.disabled) {
        hide();
        onSkip();
      }
    });

    // Trap Enter key: Ctrl/Cmd+Enter submits
    textarea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        if (!submitBtn.disabled) submitBtn.click();
      }
    });

    // Focus textarea after animation settles
    setTimeout(() => textarea.focus(), 150);
  }

  function hide() {
    if (_skipTimer) {
      clearInterval(_skipTimer);
      _skipTimer = null;
    }
    if (_overlay) {
      _overlay.remove();
      _overlay = null;
    }
  }

  function isVisible() {
    return _overlay !== null;
  }

  function _escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  return { show, hide, isVisible };
})();
