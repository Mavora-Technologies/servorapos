// apps/web/components/pos/PosIdleSplashLock.tsx
'use client';

import { useState, useEffect } from 'react';
import {
  Lock,
  Flame,
  Sparkles,
  Utensils,
  SlidersHorizontal,
  X,
  Check,
  Building2,
  Pointer,
  ChevronRight,
} from 'lucide-react';
import { fetchApi } from '@/lib/api';
import { getOptimizedMenuImageUrl } from '@/lib/cloudinary';

export interface PosSplashMenuItem {
  id: number;
  name: string;
  category: string;
  description: string | null;
  price: number;
  imageUrl: string | null;
  imageHeroUrl: string | null;
  unitsSold30d: number;
  badge: 'TOP_SELLER' | 'FEATURED' | 'MENU_HIGHLIGHT';
  rank: number;
}

export interface PosDisplaySettingsDTO {
  branchId: number | null;
  displayMode: 'TOP_SELLERS' | 'CUSTOM_CURATED' | 'HYBRID';
  inactivityTimeoutSeconds: number;
  slideIntervalSeconds: number;
  showPrices: boolean;
  headline: string | null;
  subheadline: string | null;
  curatedMenuItemIds: number[];
}

interface CatalogOption {
  id: string;
  name: string;
  category: string;
  price: number;
  isCombo?: boolean;
}

interface PosIdleSplashLockProps {
  isOpen: boolean;
  businessName: string;
  branchId: number | null;
  branchName: string;
  currencySymbol: string;
  isRegisterOpen: boolean;
  canConfigureDisplay: boolean;
  settings: PosDisplaySettingsDTO;
  items: PosSplashMenuItem[];
  catalogOptions: CatalogOption[];
  onRequestUnlock: () => void;
  onSettingsUpdated: () => Promise<void> | void;
}

export default function PosIdleSplashLock({
  isOpen,
  businessName,
  branchId,
  branchName,
  currencySymbol,
  isRegisterOpen,
  canConfigureDisplay,
  settings,
  items,
  catalogOptions,
  onRequestUnlock,
  onSettingsUpdated,
}: PosIdleSplashLockProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const [isConfigOpen, setIsConfigOpen] = useState(false);

  // Manager Config Form State
  const [displayMode, setDisplayMode] = useState(settings.displayMode);
  const [timeoutSec, setTimeoutSec] = useState(settings.inactivityTimeoutSeconds);
  const [slideSec, setSlideSec] = useState(settings.slideIntervalSeconds);
  const [showPrices, setShowPrices] = useState(settings.showPrices);
  const [headline, setHeadline] = useState(settings.headline || '');
  const [curatedIds, setCuratedIds] = useState<number[]>(settings.curatedMenuItemIds || []);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setDisplayMode(settings.displayMode);
    setTimeoutSec(settings.inactivityTimeoutSeconds);
    setSlideSec(settings.slideIntervalSeconds);
    setShowPrices(settings.showPrices);
    setHeadline(settings.headline || '');
    setCuratedIds(settings.curatedMenuItemIds || []);
  }, [settings]);

  // Live clock
  useEffect(() => {
    if (!isOpen) return;
    const clock = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(clock);
  }, [isOpen]);

  // Auto-rotate featured menu slides
  useEffect(() => {
    if (!isOpen || items.length <= 1 || isConfigOpen) return;
    const ms = Math.max(3, settings.slideIntervalSeconds || 6) * 1000;
    const timer = setInterval(() => {
      setActiveIndex((prev) => (prev + 1) % items.length);
    }, ms);
    return () => clearInterval(timer);
  }, [isOpen, items.length, settings.slideIntervalSeconds, isConfigOpen]);

  useEffect(() => {
    if (activeIndex >= items.length) setActiveIndex(0);
  }, [activeIndex, items.length]);

  if (!isOpen) return null;

  const activeItem = items[activeIndex] || null;

  const toggleCurated = (idNum: number) => {
    setCuratedIds((prev) => {
      if (prev.includes(idNum)) return prev.filter((id) => id !== idNum);
      if (prev.length >= 5) return prev;
      return [...prev, idNum];
    });
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;
    setSaveError(null);
    setIsSaving(true);
    try {
      await fetchApi('/api/v1/pos/display-settings', {
        method: 'PUT',
        body: JSON.stringify({
          branchId,
          displayMode,
          inactivityTimeoutSeconds: timeoutSec,
          slideIntervalSeconds: slideSec,
          showPrices,
          headline: headline.trim() || null,
          curatedMenuItemIds: curatedIds,
        }),
      });
      await onSettingsUpdated();
      setIsConfigOpen(false);
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save display settings');
    } finally {
      setIsSaving(false);
    }
  };

  const timeString = now.toLocaleTimeString('en-KE', {
    hour: '2-digit',
    minute: '2-digit',
  });
  const dateString = now.toLocaleDateString('en-KE', {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
  });

  const selectableMenuItems = catalogOptions.filter(
    (c) => !c.isCombo && !Number.isNaN(Number(c.id))
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="POS Terminal Lock & Featured Menu Display"
      className="fixed inset-0 z-50 bg-slate-950 text-white flex flex-col lg:flex-row overflow-hidden select-none"
    >
      {/* LEFT / HERO SHOWCASE (Cinematic Crossfade Merchandising Stage) */}
      <div
        onClick={() => !isConfigOpen && onRequestUnlock()}
        className="relative flex-1 min-h-[56dvh] lg:min-h-full overflow-hidden cursor-pointer group bg-slate-950"
      >
        {/* Crossfading Stacked Hero Images */}
        {items.length > 0 ? (
          items.map((item, idx) => {
            const src = item.imageHeroUrl || getOptimizedMenuImageUrl(item.imageUrl, 'card');
            const isCurrent = idx === activeIndex;
            return (
              <div
                key={item.id}
                aria-hidden={!isCurrent}
                className={`absolute inset-0 transition-all duration-1000 ease-out ${
                  isCurrent ? 'opacity-100 scale-[1.03]' : 'opacity-0 scale-100 pointer-events-none'
                }`}
              >
                {src ? (
                  <img
                    src={src}
                    alt={item.name}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full bg-gradient-to-br from-servora-navy via-slate-900 to-blue-950 flex items-center justify-center">
                    <Utensils size={96} className="text-white/10" />
                  </div>
                )}
              </div>
            );
          })
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-servora-navy via-slate-900 to-blue-950 flex items-center justify-center">
            <Utensils size={96} className="text-white/10" />
          </div>
        )}

        {/* Layered Editorial Scrims for Effortless Legibility */}
        <div className="absolute inset-0 bg-gradient-to-t from-slate-950 via-slate-950/40 to-slate-950/55" />
        <div className="absolute inset-0 bg-gradient-to-r from-slate-950/65 via-transparent to-transparent" />

        {/* Top Bar: Brand Identity & Register Status */}
        <div className="relative z-10 p-5 sm:p-8 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-servora-core/95 ring-1 ring-white/25 text-white font-black text-sm flex items-center justify-center shadow-lg shadow-servora-core/30 shrink-0">
              {businessName.slice(0, 2).toUpperCase()}
            </div>
            <div className="min-w-0">
              <span className="text-sm sm:text-base font-bold tracking-tight block truncate drop-shadow-xs">
                {businessName}
              </span>
              <span className="text-[11px] text-white/75 flex items-center gap-1 truncate">
                <Building2 size={11} className="shrink-0" /> {branchName}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[10.5px] font-bold border backdrop-blur-md shadow-xs ${
                isRegisterOpen
                  ? 'bg-emerald-950/60 border-emerald-400/35 text-emerald-200'
                  : 'bg-rose-950/60 border-rose-400/35 text-rose-200'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  isRegisterOpen ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'
                }`}
              />
              <span>{isRegisterOpen ? 'Register Open' : 'Register Closed'}</span>
            </span>

            {canConfigureDisplay && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsConfigOpen(true);
                }}
                className="p-2 rounded-xl bg-slate-950/45 hover:bg-slate-900/75 border border-white/15 backdrop-blur-md transition-colors cursor-pointer"
                title="Configure Splash Screen & Idle Timeout"
                aria-label="Configure Splash Screen"
              >
                <SlidersHorizontal size={15} />
              </button>
            )}
          </div>
        </div>

        {/* Bottom Featured Dish Spotlight */}
        <div className="absolute inset-x-0 bottom-0 z-10 p-6 sm:p-10 space-y-3.5">
          {settings.headline && (
            <p className="text-[11px] font-bold uppercase tracking-[0.22em] text-blue-300/95">
              {settings.headline}
            </p>
          )}

          {activeItem ? (
            <div className="space-y-2.5 max-w-2xl">
              <div className="flex flex-wrap items-center gap-2">
                {activeItem.badge === 'TOP_SELLER' ? (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-400 text-slate-950 text-[10px] font-black uppercase tracking-wider shadow-sm">
                    <Flame size={11} /> #{activeItem.rank} Most Popular
                  </span>
                ) : activeItem.badge === 'FEATURED' ? (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-servora-core text-white text-[10px] font-black uppercase tracking-wider shadow-sm">
                    <Sparkles size={11} /> Featured Special
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/15 text-white text-[10px] font-bold uppercase tracking-wider backdrop-blur-md border border-white/10">
                    {activeItem.category}
                  </span>
                )}
                <span className="text-xs font-medium text-white/80 tracking-wide">
                  {activeItem.category}
                </span>
              </div>

              <h1 className="text-2xl sm:text-4xl lg:text-5xl font-black tracking-tight leading-[1.08] drop-shadow-sm">
                {activeItem.name}
              </h1>

              {activeItem.description && (
                <p className="text-xs sm:text-sm text-white/80 line-clamp-2 max-w-xl leading-relaxed">
                  {activeItem.description}
                </p>
              )}

              {settings.showPrices && (
                <div className="pt-1">
                  <div className="inline-flex items-baseline gap-1.5 px-4 py-2 rounded-2xl bg-white/95 backdrop-blur-md text-slate-950 shadow-xl ring-1 ring-white/40">
                    <span className="text-[11px] sm:text-xs font-bold uppercase tracking-wider text-slate-500">
                      {currencySymbol}
                    </span>
                    <span className="font-mono font-black text-lg sm:text-2xl tabular-nums tracking-tight">
                      {activeItem.price.toLocaleString()}
                    </span>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              <h1 className="text-2xl sm:text-4xl font-black tracking-tight">{businessName}</h1>
              <p className="text-xs sm:text-sm text-white/70">
                Terminal locked for security. Tap below to sign in with your staff POS PIN.
              </p>
            </div>
          )}

          {/* Sleek Slide Progress Indicators */}
          {items.length > 1 && (
            <div className="flex items-center gap-2 pt-2">
              {items.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveIndex(idx);
                  }}
                  aria-label={`View slide ${idx + 1}: ${item.name}`}
                  className={`h-1.5 rounded-full transition-all duration-300 cursor-pointer ${
                    idx === activeIndex
                      ? 'w-10 bg-white shadow-xs'
                      : 'w-2.5 bg-white/30 hover:bg-white/60'
                  }`}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* RIGHT / BOTTOM LOCK DOCK (Ambient Glass Panel + Clock + Thumbnail Lineup + Unlock CTA) */}
      <div className="relative w-full lg:w-[350px] xl:w-[395px] bg-gradient-to-b from-slate-950 via-slate-900 to-slate-950 border-t lg:border-t-0 lg:border-l border-white/10 p-5 sm:p-7 flex flex-col justify-between gap-5 shrink-0 overflow-hidden">
        {/* Subtle Ambient Glow */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 -right-24 w-64 h-64 rounded-full bg-servora-core/15 blur-3xl"
        />

        {/* Live Clock & Lock Status */}
        <div className="relative z-10 flex lg:flex-col items-center lg:items-start justify-between gap-2.5">
          <div>
            <div className="text-3xl sm:text-5xl font-mono font-black tracking-tight tabular-nums text-white leading-none">
              {timeString}
            </div>
            <p className="text-xs sm:text-sm text-slate-400 font-medium mt-1.5">{dateString}</p>
          </div>

          <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/[0.06] border border-white/10 text-[11px] font-semibold text-slate-300">
            <Lock size={11} className="text-servora-core" />
            <span>Terminal Locked</span>
          </div>
        </div>

        {/* Desktop Signature Lineup with Crisp Dish Thumbnails */}
        {items.length > 1 && (
          <div className="relative z-10 hidden lg:flex flex-col gap-2.5 flex-1 justify-center my-2 min-h-0">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold uppercase tracking-[0.16em] text-slate-400">
                {settings.displayMode === 'CUSTOM_CURATED'
                  ? 'Featured Menu Lineup'
                  : 'Most Popular Signatures'}
              </span>
              <span className="text-[10px] font-mono text-slate-500">
                {activeIndex + 1}/{items.length}
              </span>
            </div>

            <div className="space-y-1.5 overflow-y-auto pr-0.5">
              {items.map((item, idx) => {
                const isCurrent = idx === activeIndex;
                const thumbSrc = getOptimizedMenuImageUrl(item.imageUrl, 'thumb');

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveIndex(idx)}
                    className={`w-full flex items-center gap-3 p-2 rounded-2xl text-left transition-all duration-200 cursor-pointer border ${
                      isCurrent
                        ? 'bg-white/[0.09] border-servora-core/60 text-white shadow-md shadow-black/20'
                        : 'bg-white/[0.03] border-white/[0.05] text-slate-300 hover:bg-white/[0.07]'
                    }`}
                  >
                    <div className="w-10 h-10 rounded-xl overflow-hidden bg-slate-800 border border-white/10 shrink-0 flex items-center justify-center">
                      {thumbSrc ? (
                        <img
                          src={thumbSrc}
                          alt={item.name}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <Utensils size={14} className="text-slate-500" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <span
                        className={`text-xs block truncate ${
                          isCurrent ? 'font-bold text-white' : 'font-semibold text-slate-200'
                        }`}
                      >
                        {item.name}
                      </span>
                      <span className="text-[10px] text-slate-400 block truncate">
                        {item.category}
                      </span>
                    </div>

                    {settings.showPrices && (
                      <span
                        className={`font-mono text-[11px] font-bold tabular-nums shrink-0 ${
                          isCurrent ? 'text-blue-300' : 'text-slate-400'
                        }`}
                      >
                        {currencySymbol} {item.price.toLocaleString()}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Primary Unlock CTA + Minimal Prompt */}
        <div className="relative z-10 space-y-2.5">
          <button
            type="button"
            onClick={onRequestUnlock}
            className="w-full py-3.5 px-5 bg-servora-core hover:bg-blue-600 active:scale-[0.99] text-white rounded-2xl text-sm font-bold shadow-lg shadow-servora-core/25 ring-1 ring-white/15 flex items-center justify-between transition-all cursor-pointer group"
          >
            <span className="flex items-center gap-2.5">
              <span className="w-7 h-7 rounded-xl bg-white/15 flex items-center justify-center">
                <Lock size={14} />
              </span>
              <span>Unlock with Staff POS PIN</span>
            </span>
            <ChevronRight
              size={16}
              className="text-white/80 transition-transform group-hover:translate-x-0.5"
            />
          </button>

          <p className="text-[11px] text-center text-slate-400/90 flex items-center justify-center gap-1.5 font-medium">
            <Pointer size={11} className="text-slate-500" />
            <span>Tap anywhere to resume sales</span>
          </p>
        </div>
      </div>

      {/* MANAGER SPLASH & IDLE LOCK CONFIGURATION MODAL */}
      {isConfigOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-[60] bg-black/75 flex items-center justify-center p-4 backdrop-blur-xs text-servora-navy"
        >
          <form
            onSubmit={handleSaveConfig}
            className="bg-white rounded-2xl max-w-lg w-full p-5 shadow-2xl space-y-4 max-h-[90dvh] overflow-y-auto"
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-servora-navy">
                  Splash &amp; Idle Lock Configuration
                </h3>
                <p className="text-[11px] text-gray-500">
                  Outlet: {branchName} &bull; RBAC-enforced merchandising &amp; auto-lock policy
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsConfigOpen(false)}
                className="text-gray-400 hover:text-servora-navy p-1 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {saveError && (
              <div className="p-2.5 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl text-xs font-semibold">
                {saveError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-bold mb-1">Display Mode</label>
                <select
                  value={displayMode}
                  onChange={(e) =>
                    setDisplayMode(
                      e.target.value as 'TOP_SELLERS' | 'CUSTOM_CURATED' | 'HYBRID'
                    )
                  }
                  className="w-full p-2 bg-slate-50 border border-gray-200 rounded-xl font-semibold"
                >
                  <option value="TOP_SELLERS">Top 5 Best Sellers (Auto)</option>
                  <option value="HYBRID">Hybrid (Featured + Top Sellers)</option>
                  <option value="CUSTOM_CURATED">Custom Curated Menu Only</option>
                </select>
              </div>

              <div>
                <label className="block font-bold mb-1">Idle Auto-Lock Timeout</label>
                <select
                  value={timeoutSec}
                  onChange={(e) => setTimeoutSec(Number(e.target.value))}
                  className="w-full p-2 bg-slate-50 border border-gray-200 rounded-xl font-semibold"
                >
                  <option value={0}>Disabled (Manual Lock Only)</option>
                  <option value={60}>1 Minute</option>
                  <option value={120}>2 Minutes</option>
                  <option value={180}>3 Minutes (Recommended)</option>
                  <option value={300}>5 Minutes</option>
                </select>
              </div>

              <div>
                <label className="block font-bold mb-1">Slide Rotation (Seconds)</label>
                <input
                  type="number"
                  min={3}
                  max={30}
                  value={slideSec}
                  onChange={(e) => setSlideSec(Number(e.target.value) || 6)}
                  className="w-full p-2 bg-slate-50 border border-gray-200 rounded-xl font-mono font-bold"
                />
              </div>

              <label className="flex items-center gap-2 pt-5 font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={showPrices}
                  onChange={(e) => setShowPrices(e.target.checked)}
                  className="w-4 h-4 rounded text-servora-core"
                />
                <span>Display Selling Prices</span>
              </label>
            </div>

            <div className="text-xs">
              <label className="block font-bold mb-1">Promotional Tagline (Optional)</label>
              <input
                type="text"
                maxLength={160}
                placeholder="e.g. Freshly Grilled. Served Hot."
                value={headline}
                onChange={(e) => setHeadline(e.target.value)}
                className="w-full p-2 bg-slate-50 border border-gray-200 rounded-xl"
              />
            </div>

            {(displayMode === 'CUSTOM_CURATED' || displayMode === 'HYBRID') && (
              <div className="space-y-1.5 text-xs">
                <div className="flex justify-between items-center">
                  <span className="font-bold">
                    Select Featured Items ({curatedIds.length}/5)
                  </span>
                  {curatedIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCuratedIds([])}
                      className="text-[11px] text-rose-600 font-semibold hover:underline cursor-pointer"
                    >
                      Clear Selection
                    </button>
                  )}
                </div>
                <div className="max-h-44 overflow-y-auto border border-gray-200 rounded-xl divide-y divide-gray-100">
                  {selectableMenuItems.map((m) => {
                    const idNum = Number(m.id);
                    const picked = curatedIds.includes(idNum);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => toggleCurated(idNum)}
                        className={`w-full px-3 py-2 flex items-center justify-between text-left cursor-pointer ${
                          picked ? 'bg-blue-50 font-bold text-servora-navy' : 'hover:bg-slate-50'
                        }`}
                      >
                        <span className="truncate pr-2">
                          {m.name}{' '}
                          <span className="text-[10px] text-gray-400">({m.category})</span>
                        </span>
                        <span
                          className={`w-4 h-4 rounded flex items-center justify-center shrink-0 ${
                            picked
                              ? 'bg-servora-core text-white'
                              : 'border border-gray-300 bg-white'
                          }`}
                        >
                          {picked && <Check size={11} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-gray-100">
              <button
                type="button"
                onClick={() => setIsConfigOpen(false)}
                className="px-4 py-2 text-xs font-semibold text-gray-600 bg-gray-100 rounded-xl cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSaving}
                className="px-5 py-2 text-xs font-bold text-white bg-servora-core hover:bg-blue-700 rounded-xl disabled:opacity-50 cursor-pointer"
              >
                {isSaving ? 'Saving...' : 'Save Display Policy'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}