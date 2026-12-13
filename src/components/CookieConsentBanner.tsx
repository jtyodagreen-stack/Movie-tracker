import { useState, useEffect } from 'react';
import { ShieldCheck, X } from 'lucide-react';

export default function CookieConsentBanner() {
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    try {
      const consent = localStorage.getItem('showflix_cookie_consent');
      if (!consent) {
        // Small delay so it doesn't flicker on initial paint
        const timer = setTimeout(() => setIsVisible(true), 800);
        return () => clearTimeout(timer);
      }
    } catch {
      // Ignore storage errors in restricted iframes
    }
  }, []);

  const handleAccept = () => {
    try {
      localStorage.setItem('showflix_cookie_consent', 'accepted');
    } catch {}
    setIsVisible(false);
  };

  const handleEssentialOnly = () => {
    try {
      localStorage.setItem('showflix_cookie_consent', 'essential');
    } catch {}
    setIsVisible(false);
  };

  if (!isVisible) return null;

  return (
    <div
      role="region"
      aria-label="Cookie and Privacy Consent"
      className="fixed bottom-0 left-0 right-0 z-50 p-3 sm:p-4 bg-[#141414]/95 backdrop-blur-md border-t border-zinc-800 shadow-2xl animate-fade-in"
    >
      <div className="max-w-6xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-3 text-zinc-300 text-center sm:text-left">
          <div className="w-8 h-8 rounded-full bg-red-950/60 border border-red-800/40 flex items-center justify-center shrink-0 hidden sm:flex text-red-400">
            <ShieldCheck className="w-4 h-4" />
          </div>
          <p className="leading-relaxed">
            <span className="font-semibold text-white">Privacy &amp; Cookie Consent:</span> We use essential storage and verified advertising partners (Google AdSense) to keep ShowFlix free, analyze traffic, and power your entertainment watchlist. Read our{' '}
            <a href="/privacy.html" className="text-red-400 hover:text-red-300 underline font-medium" target="_blank" rel="noopener noreferrer">
              Privacy Policy
            </a>{' '}
            and{' '}
            <a href="/terms.html" className="text-zinc-400 hover:text-white underline">
              Terms
            </a>.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleEssentialOnly}
            className="px-3 py-1.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white transition-colors font-medium border border-zinc-700 cursor-pointer"
          >
            Essential Only
          </button>
          <button
            type="button"
            onClick={handleAccept}
            className="px-4 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white font-semibold transition-colors shadow-sm cursor-pointer"
          >
            Accept All
          </button>
          <button
            type="button"
            onClick={handleEssentialOnly}
            className="p-1 text-zinc-500 hover:text-zinc-300 transition-colors ml-1"
            title="Dismiss"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
