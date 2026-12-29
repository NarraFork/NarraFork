import type { DockviewApi } from "dockview-react";
import { createContext, type RefObject } from "react";

// With renderer="always", panel bodies live in overlays outside their tab groups.
export const DockviewSurfaceApiContext = createContext<RefObject<DockviewApi | null> | null>(null);
