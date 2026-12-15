"use client";

import * as React from "react";

// The server-wide AI switch (EJAD_AI_ENABLED), read by the admin layout on
// the server and handed down here, so client components can hide every AI
// item without asking an AI route (which answers 404 when it is off).

const AiGlobalContext = React.createContext(true);

export function AiGlobalProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: React.ReactNode;
}) {
  return (
    <AiGlobalContext.Provider value={enabled}>
      {children}
    </AiGlobalContext.Provider>
  );
}

/** Whether AI is on server-wide (the workspace switch may still be off). */
export function useAiGlobal(): boolean {
  return React.useContext(AiGlobalContext);
}
