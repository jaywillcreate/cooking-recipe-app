export interface Recipe {
  id: string;
  origin: 'seed' | 'ai' | 'web' | 'daily';
  custom: boolean;
  title: string;
  cuisine: string;
  mins: number;
  time: string;
  difficulty: 'Beginner' | 'Comfortable' | 'Adventurous';
  rating: string | null;
  reviews: number;
  desc: string;
  tags: string[];
  ingredients: string[];
  steps: string[];
  nutrition: { cal: number | string; protein: number | string; carbs: number | string; fat: number | string };
  source: string | null;
  photo: string | null;
  accent: string;
  meta: string;
  sourceLabel: string;
  saved: boolean;
  vote: number; // 1 up, -1 down, 0 none
  // 5-star rating — present only on the recipe DETAIL payload (not list/cards).
  myStars?: number;
  starsAvg?: number | null;
  starsCount?: number;
}

export interface Profile {
  name: string;
  email: string;
  emailDaily: boolean;
  cuisines: string[];
  diets: string[];
  allergies: string;
  skill: 'Beginner' | 'Comfortable' | 'Adventurous';
  time: '15 min' | '30 min' | '45 min' | '1 hr+';
  goal: 'Balanced' | 'High protein' | 'Low calorie' | 'Heart healthy' | 'No goal';
  onboarded: boolean;
  avatarUrl: string | null;
  dailyOnHand: string;
  timezone: string;
  kidFriendly: boolean;
  deliveryHour: number;
  allergens: string[];
  bakeType: string;
  bakeFlavor: string;
  targetCalories: number;
  targetProtein: number;
  targetCarbs: number;
  targetFat: number;
  hasPassword: boolean;
  emailVerified?: boolean;
  /** True when mail to/from this account is paused until the address is confirmed. */
  emailVerificationRequired?: boolean;
}

export type MealSlot = 'breakfast' | 'lunch' | 'dinner' | 'snack';

export interface Macros {
  cal: number;
  protein: number;
  carbs: number;
  fat: number;
}

/** One logged item in the nutrition tracker. */
export interface NutritionEntry extends Macros {
  id: number;
  date: string; // YYYY-MM-DD
  meal: MealSlot;
  recipeId: string | null;
  name: string;
}

/** One planned meal on the calendar (free-text or a saved recipe). */
export interface MealPlanEntry {
  id: string;
  date: string; // YYYY-MM-DD
  slot: MealSlot;
  recipeId: string | null;
  title: string;
  notes: string;
  /** The linked recipe's per-serving macros (null for free-text meals). */
  nutrition: { cal: number | string; protein: number | string; carbs: number | string; fat: number | string } | null;
  synced: boolean; // pushed to Google Calendar
}

export interface CalendarStatus {
  configured: boolean;
  connected: boolean;
  email: string | null;
  connectedAt: string | null;
}

export interface Collection {
  id: string;
  name: string;
  recipeIds: string[];
}

export interface User {
  id: string;
  email: string;
  role: 'user' | 'admin';
}
