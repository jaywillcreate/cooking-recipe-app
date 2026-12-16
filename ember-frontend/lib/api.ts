import type { CalendarStatus, Collection, Macros, MealPlanEntry, MealSlot, NutritionEntry, Profile, Recipe, User } from './types';

// Same-origin by default now that the API lives in this Next.js app (relative
// URLs → no CORS, refresh cookie is first-party). Override only for split hosting.
const BASE = process.env.NEXT_PUBLIC_API_BASE || '';

/**
 * Access token lives in memory only (never localStorage — avoids XSS token
 * theft). It's re-obtained on load via the httpOnly refresh cookie.
 */
let accessToken: string | null = null;
export const setAccessToken = (t: string | null): void => {
  accessToken = t;
};
export const getAccessToken = (): string | null => accessToken;

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// One refresh at a time: the refresh token rotates on every use, so parallel
// 401s must share a single call instead of racing each other for it.
let refreshInFlight: Promise<boolean> | null = null;
function refreshAccessToken(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = doRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

async function doRefresh(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${BASE}/api/auth/refresh`, { method: 'POST', credentials: 'include' });
      if (res.ok) {
        const data = (await res.json()) as { accessToken: string };
        accessToken = data.accessToken;
        return true;
      }
      // 409 = another tab rotated the token a moment ago and the browser now
      // holds its replacement cookie — one retry picks that up.
      if (res.status !== 409) return false;
    } catch {
      return false;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

interface ApiOpts {
  method?: string;
  body?: unknown;
  retry?: boolean;
}

/** Core request helper: attaches bearer token, retries once after refresh. */
export async function api<T = unknown>(path: string, opts: ApiOpts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;

  const res = await fetch(`${BASE}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    credentials: 'include',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  if (res.status === 401 && opts.retry !== false) {
    if (await refreshAccessToken()) return api<T>(path, { ...opts, retry: false });
  }

  if (res.status === 204) return undefined as T;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, (data as { message?: string }).message || 'Request failed', (data as { error?: string }).error);
  }
  return data as T;
}

// ─── Typed endpoint helpers ─────────────────────────────────────────────────
export const authApi = {
  register: (email: string, password: string, name?: string) =>
    api<{ accessToken: string; user: User }>('/api/auth/register', { body: { email, password, name } }),
  login: (email: string, password: string, remember = true) =>
    api<{ accessToken: string; user: User }>('/api/auth/login', { body: { email, password, remember } }),
  refresh: refreshAccessToken,
  logout: () => api('/api/auth/logout', { method: 'POST' }),
  me: () => api<{ user: User }>('/api/auth/me'),
  sendVerification: () => api<{ result: 'sent' | 'already_verified' }>('/api/auth/verify/send', { method: 'POST' }),
  verifyEmail: (token: string) => api<{ ok: boolean }>('/api/auth/verify', { body: { token } }),
};

export const profileApi = {
  get: () => api<{ profile: Profile }>('/api/profile'),
  patch: (patch: Partial<Profile>) => api('/api/profile', { method: 'PATCH', body: patch }),
  setAvatar: (avatarUrl: string | null) => api('/api/profile/avatar', { method: 'PUT', body: { avatarUrl } }),
  changePassword: (body: { currentPassword?: string; newPassword: string }) =>
    api('/api/profile/password', { body }),
  /** Permanently delete the account and everything in it. */
  deleteAccount: (body: { password?: string; confirmEmail?: string }) => api('/api/profile', { method: 'DELETE', body }),
};

/** External recipe found by the live web search (links out to the source). */
export interface WebRecipeLink {
  title: string;
  url: string;
  source: string;
  snippet: string;
  image?: string;
}

export const nutritionApi = {
  day: (date: string) =>
    api<{ entries: NutritionEntry[]; totals: Macros; targets: Macros }>(`/api/nutrition?date=${date}`),
  add: (body: { date: string; meal: MealSlot; name: string; recipeId?: string } & Partial<Macros>) =>
    api<{ entry: NutritionEntry }>('/api/nutrition', { body }),
  remove: (id: number) => api(`/api/nutrition/${id}`, { method: 'DELETE' }),
};

export const mealPlanApi = {
  range: (start: string, end: string) => api<{ entries: MealPlanEntry[] }>(`/api/meal-plan?start=${start}&end=${end}`),
  upsert: (body: { date: string; slot: MealSlot; recipeId?: string | null; title?: string; notes?: string }) =>
    api<{ entry: MealPlanEntry }>('/api/meal-plan', { body }),
  remove: (id: string) => api(`/api/meal-plan/${id}`, { method: 'DELETE' }),
  syncToCalendar: (id: string) => api<{ synced: boolean; htmlLink: string }>(`/api/meal-plan/${id}/calendar`, { method: 'POST' }),
  /** Every planned recipe for the week rolled into one aisle-sorted list. */
  shoppingList: (start: string, end: string) =>
    api<WeekListResponse>(`/api/meal-plan/shopping-list?start=${start}&end=${end}`),
};

/** One merged line on the week list — a single thing to buy. */
export interface WeekListItem {
  id: string;
  name: string;
  /** Summed quantity, e.g. "1½ lb · 3 cloves". Empty when the recipes never gave one. */
  quantity: string;
  recipes: string[];
  aisle: string;
  aisleLabel: string;
  have: boolean;
}

export interface WeekListResponse {
  start: string;
  end: string;
  groups: { key: string; label: string; items: WeekListItem[] }[];
  /** Items matched against the cook's "usually on hand" staples. */
  onHand: WeekListItem[];
  recipes: { date: string; slot: string; title: string; recipeId: string | null }[];
  /** Planned meals with no linked recipe — nothing to shop for. */
  unplanned: { date: string; slot: string; title: string }[];
  counts: { items: number; onHand: number; recipes: number };
  pantryTerms: string[];
}

/** One ingredient's contribution to the calculated totals. */
export interface NutritionBreakdown {
  line: string;
  term: string;
  matchedTo: string | null;
  fdcId: number | null;
  grams: number;
  basis: 'weight' | 'portion' | 'density' | 'fallback' | 'none';
  note: string;
  cal: number;
  protein: number;
  carbs: number;
  fat: number;
  negligible: boolean;
}

/** Per-serving macros computed from USDA food data rather than estimated. */
export interface CalculatedNutrition {
  source: 'usda';
  servings: number;
  perServing: { cal: number; protein: number; carbs: number; fat: number };
  confidence: 'high' | 'medium' | 'low';
  matchedShare: number;
  matchedCount: number;
  totalCount: number;
  breakdown: NutritionBreakdown[];
  computedAt: string;
}

/** Why no calculated figures came back — each reads differently to a cook. */
export type NutritionGap = 'insufficient_match' | 'unavailable';

export interface NutritionResponse {
  nutrition: CalculatedNutrition | null;
  reason?: NutritionGap;
  /** False when the deployment has no USDA API key of its own. */
  configured: boolean;
}

export const nutritionCalcApi = {
  get: (recipeId: string) => api<NutritionResponse>(`/api/recipes/${recipeId}/nutrition`),
  recalculate: (recipeId: string) => api<NutritionResponse>(`/api/recipes/${recipeId}/nutrition`, { method: 'POST' }),
};

export interface ShareState {
  isPublic: boolean;
  slug: string | null;
  url: string | null;
}

export const shareApi = {
  get: (recipeId: string) => api<ShareState>(`/api/recipes/${recipeId}/share`),
  publish: (recipeId: string) => api<ShareState>(`/api/recipes/${recipeId}/share`, { method: 'POST' }),
  unpublish: (recipeId: string) => api<ShareState>(`/api/recipes/${recipeId}/share`, { method: 'DELETE' }),
};

export const calendarApi = {
  status: () => api<CalendarStatus>('/api/integrations/google-calendar'),
  startConnect: () => api<{ url: string }>('/api/integrations/google-calendar/start'),
  disconnect: () => api('/api/integrations/google-calendar', { method: 'DELETE' }),
};

export const recipeApi = {
  /** Personalized "Fresh from the kitchen" feed + live web finds. */
  fresh: (part?: 'recipes' | 'web') =>
    api<{ recipes: Recipe[]; web: WebRecipeLink[] }>(`/api/recipes/fresh${part ? `?part=${part}` : ''}`),
  /** How many recipes are in the cookbook — without downloading them. */
  savedCount: () => api<{ count: number }>('/api/recipes?scope=saved&count=1'),
  list: (params: { scope?: string; q?: string; cuisine?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.q) qs.set('q', params.q);
    if (params.cuisine) qs.set('cuisine', params.cuisine);
    return api<{ recipes: Recipe[] }>(`/api/recipes?${qs.toString()}`);
  },
  get: (id: string) => api<{ recipe: Recipe }>(`/api/recipes/${id}`),
  /** Delete one of your own recipes (catalogue recipes can't be deleted). */
  remove: (id: string) => api<{ ok: boolean }>(`/api/recipes/${id}`, { method: 'DELETE' }),
  rate: (id: string, stars: number) =>
    api<{ myStars: number; starsAvg: number | null; starsCount: number }>(`/api/recipes/${id}/rate`, { body: { stars } }),
  email: (id: string, body: { to: string; note?: string }) =>
    api<{ sent: number; recipients: number; delivered: boolean }>(`/api/recipes/${id}/email`, { body }),
  feedback: (id: string, vote: 1 | -1 | 0) => api<{ vote: number }>(`/api/recipes/${id}/feedback`, { body: { vote } }),
};

export interface Store {
  name: string;
  brand?: string;
  address?: string;
  distanceMi: number;
  mapsUrl: string;
  priceTier: 1 | 2 | 3;
  priceLabel: '$' | '$$' | '$$$';
}
export interface StoreResult {
  location: { zip: string; city: string; state: string; lat: number; lon: number };
  stores: Store[];
  mapsUrl: string;
}
export const storesApi = {
  near: (zip: string) => api<StoreResult>(`/api/stores?zip=${encodeURIComponent(zip)}`),
};

export const shoppingApi = {
  email: (body: { title: string; items: string[]; to?: string }) =>
    api<{ sent: number; recipients: number; delivered: boolean }>('/api/shopping-list/email', { body }),
};

export const cookbookApi = {
  save: (recipeId: string) => api<{ saved: boolean; count: number }>(`/api/cookbook/saves/${recipeId}`, { method: 'POST' }),
  unsave: (recipeId: string) => api<{ saved: boolean; count: number }>(`/api/cookbook/saves/${recipeId}`, { method: 'DELETE' }),
  collections: () => api<{ collections: Collection[] }>('/api/cookbook/collections'),
  createCollection: (name: string) => api<{ collection: Collection }>('/api/cookbook/collections', { body: { name } }),
  deleteCollection: (id: string) => api(`/api/cookbook/collections/${id}`, { method: 'DELETE' }),
  toggleCollection: (collectionId: string, recipeId: string) =>
    api<{ inCollection: boolean }>(`/api/cookbook/collections/${collectionId}/toggle`, { body: { recipeId } }),
  addTag: (recipeId: string, tag: string) => api<{ tag: string }>(`/api/cookbook/tags/${recipeId}`, { body: { tag } }),
  removeTag: (recipeId: string, tag: string) =>
    api(`/api/cookbook/tags/${recipeId}/${encodeURIComponent(tag)}`, { method: 'DELETE' }),
};

export const sitesApi = {
  list: () => api<{ sites: string[] }>('/api/sites'),
  follow: (domain: string) => api<{ domain: string; via: string; recipe: Recipe }>('/api/sites', { body: { domain } }),
  unfollow: (domain: string) => api(`/api/sites/${encodeURIComponent(domain)}`, { method: 'DELETE' }),
};

export const generateApi = {
  /** One create request → up to 3 distinct recipe variations to pick from. */
  create: (body: { craving: string; cuisine: string; time: string; skill: string; onHand: string; kidFriendly?: boolean; bakeType?: string; bakeFlavor?: string; save?: boolean }) =>
    api<{ recipes: Recipe[]; recipe: Recipe; usage: { used: number; limit: number } }>('/api/generate', { body }),
  quota: () => api<{ used: number; limit: number; remaining: number }>('/api/generate/quota'),
  edit: (body: { recipeText: string; instruction: string; save?: boolean }) =>
    api<{ recipe: Recipe; usage: { used: number; limit: number } }>('/api/generate/edit', { body }),
};

export const dailyApi = {
  today: () => api<{ daily: (Recipe & { date: string; emailedAt: string | null }) | null }>('/api/daily/today'),
  generate: (force = false) =>
    api<{ recipe: Recipe; alreadyExisted: boolean }>(`/api/daily/generate?force=${force ? 1 : 0}`, { method: 'POST' }),
};

export const photoApi = {
  upload: (dataUrl: string, target: { kind: 'avatar' } | { kind: 'recipe'; recipeId: string }) =>
    api<{ url: string }>('/api/photos', { body: { dataUrl, target } }),
};

export type ImageProvider = 'gemini' | 'pollinations' | 'user' | 'none';
export interface StepFeedback {
  tags?: string[];
  note?: string;
}
export const imagesApi = {
  /** Resolve a recipe hero (no stepIndex) or method-step image. */
  generate: (recipeId: string, stepIndex?: number) =>
    api<{ url: string | null; provider: ImageProvider; rev?: number }>('/api/images/generate', {
      body: stepIndex === undefined ? { recipeId } : { recipeId, stepIndex },
    }),
  /** Regenerate a step image applying the user's feedback; returns the improved image. */
  regenerateStep: (recipeId: string, stepIndex: number, feedback: StepFeedback) =>
    api<{ url: string | null; provider: ImageProvider; rev?: number; capped?: boolean }>('/api/images/generate', {
      body: { recipeId, stepIndex, regenerate: true, feedback },
    }),
  /** Plan the recipe's step photos (once per recipe) before requesting them. Never throws for a missing plan. */
  prepareGuide: (recipeId: string, part: 'plan' | 'set') =>
    api<{ part: string; ok: boolean; provider: ImageProvider }>('/api/images/guide', { body: { recipeId, part } }),
  /** Record 👍/👎 feedback (with optional issue tags) on a step image. */
  feedback: (recipeId: string, stepIndex: number, vote: 1 | -1, tags?: string[], note?: string) =>
    api<{ ok: boolean }>('/api/images/feedback', { body: { recipeId, stepIndex, vote, tags, note } }),
};

export { BASE as API_BASE };
