import { vi } from "vitest";

// jsdom has no layout, so it cannot scroll and says so on every call.
window.scrollTo = vi.fn();
