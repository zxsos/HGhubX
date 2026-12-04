import { HAPTIC_LEVELS, type HapticLevel } from "../lib/haptics";

export type PlaybackWheelHaptics = "app" | HapticLevel;
export type PlaybackWheelEdgeMode = "adaptive" | "clamp";

export const DEFAULT_WHEEL_TRANSPARENCY = 70;
export const MAX_WHEEL_TRANSPARENCY = 100;
export const DEFAULT_WHEEL_SIZE = 240;
export const MIN_WHEEL_SIZE = 180;
export const MAX_WHEEL_SIZE = 276;
export const WHEEL_SIZE_STEP = 4;
export const DEFAULT_WHEEL_EDGE_MODE: PlaybackWheelEdgeMode = "adaptive";

export function normalizeWheelTransparency(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(MAX_WHEEL_TRANSPARENCY, Math.round(value)))
    : DEFAULT_WHEEL_TRANSPARENCY;
}

export function normalizeWheelHaptics(value: unknown): PlaybackWheelHaptics {
  return HAPTIC_LEVELS.find(level => level === value) ?? "app";
}

export function normalizeWheelSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_WHEEL_SIZE;
  const clamped = Math.max(MIN_WHEEL_SIZE, Math.min(MAX_WHEEL_SIZE, value));
  return Math.round(clamped / WHEEL_SIZE_STEP) * WHEEL_SIZE_STEP;
}

export function normalizeWheelEdgeMode(value: unknown): PlaybackWheelEdgeMode {
  return value === "clamp" ? "clamp" : DEFAULT_WHEEL_EDGE_MODE;
}
