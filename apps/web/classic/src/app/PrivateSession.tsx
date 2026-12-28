import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useEffect, useRef } from 'react';

const ScopeContext = createContext('guest');
let activePrivateClient: QueryClient | null = null;

export function usePrivateSessionScope(): string {
  return useContext(ScopeContext);
}

/** 获取当前已挂载的私有会话 QueryClient（若处于访客态则返回 null） */
export function getActivePrivateQueryClient(): QueryClient | null {
  return activePrivateClient;
}

export function PrivateSession({
  scope,
  client,
  children,
}: {
  scope: string;
  client: QueryClient;
  children: ReactNode;
}) {
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    activePrivateClient = client;
    return () => {
      mounted.current = false;
      if (activePrivateClient === client) {
        activePrivateClient = null;
      }
      queueMicrotask(() => {
        if (mounted.current) return;
        void client.cancelQueries();
        client.clear();
      });
    };
  }, [client]);

  return (
    <ScopeContext.Provider value={scope}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </ScopeContext.Provider>
  );
}
