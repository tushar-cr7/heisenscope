import { configure } from "@testing-library/react";
import { vi } from "vitest";

// A query by role and name makes jsdom work out the role and name of every element again after each
// render: hundreds of milliseconds here, and several times that when the machine is busy. This and
// testTimeout in vite.config.ts are budgets for that work. No assertion depends on either.
configure({ asyncUtilTimeout: 5000 });

// jsdom has no layout, so it cannot scroll and says so on every call.
window.scrollTo = vi.fn();
