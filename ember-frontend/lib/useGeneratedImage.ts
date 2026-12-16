'use client';
import { useEffect, useState } from 'react';
import { imagesApi, ApiError } from './api';

interface Opts {
  stepIndex?: number;
  /**
   * When false, the request is held. Step images pass the guide's readiness
   * here so the hero and the shot plan exist before any step is requested.
   */
  enabled?: boolean;
}

// A visual guide asks for a dozen photos at once. Let a few run at a time so
// the image provider isn't hit with all of them in the same second (which is
// when it starts refusing requests) and the first steps arrive first.
const MAX_PARALLEL_STEPS = 4;
let running = 0;
const waiting: (() => void)[] = [];
function acquire(): Promise<void> {
  if (running < MAX_PARALLEL_STEPS) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}
function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

/**
 * Resolve the image for a recipe hero (omit `stepIndex`) or a method step.
 *
 * Hero: starts from `fallbackUrl` (the same-origin image proxy) and swaps in
 * the generated image once /api/images/generate resolves it.
 * Step: there is no stand-in — `empty` is true when no photo could be made,
 * and `retry()` asks again.
 *
 * `ready` flips true when the endpoint has responded (success or not).
 */
export function useGeneratedImage(
  recipeId: string,
  fallbackUrl: string,
  opts: Opts = {},
): { url: string; ready: boolean; empty: boolean; reason: string | null; retry: () => void } {
  const { stepIndex, enabled = true } = opts;
  const isStep = stepIndex !== undefined;
  const [url, setUrl] = useState(fallbackUrl);
  const [ready, setReady] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setReady(false);
    setEmpty(false);
    setReason(null);
    setUrl(fallbackUrl);
    if (!recipeId || !enabled) return;

    (async () => {
      if (isStep) await acquire();
      try {
        if (!alive) return;
        const r = await imagesApi.generate(recipeId, stepIndex);
        if (!alive) return;
        if (r?.url) setUrl(r.url);
        else if (isStep) setEmpty(true);
      } catch (err) {
        // Hero keeps its fallback; a step has nothing to fall back to.
        if (alive && isStep) {
          setEmpty(true);
          if (err instanceof ApiError && err.status === 429) setReason(err.message);
        }
      } finally {
        if (isStep) release();
        if (alive) setReady(true);
      }
    })();

    return () => {
      alive = false;
    };
  }, [recipeId, stepIndex, isStep, fallbackUrl, enabled, attempt]);

  return { url, ready, empty, reason, retry: () => setAttempt((n) => n + 1) };
}
