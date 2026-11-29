"use client";

import { createContext } from "react";

/** Open the run report of the run a chat message started (by its session entry id). */
export const RunReportContext = createContext<((entryId: string) => void) | null>(null);
