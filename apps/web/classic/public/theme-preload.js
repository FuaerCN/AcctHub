(() => {
  try {
    const saved = localStorage.getItem('color-scheme');
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute('content', saved === 'light' || saved === 'dark' ? saved : 'light dark');
    }
    const savedLang = localStorage.getItem('accthub_lang');
    if (savedLang && ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].includes(savedLang)) {
      document.documentElement.lang = savedLang;
    }
    const fontsLink = document.getElementById('google-fonts');
    if (fontsLink) {
      const activate = () => {
        fontsLink.media = 'all';
      };
      if (fontsLink.sheet) activate();
      else fontsLink.addEventListener('load', activate, { once: true });
    }
  } catch (err) {
    console.warn('Theme preload skipped:', err);
  }
})();
