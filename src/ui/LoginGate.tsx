import { LoginScreen } from "./Login/LoginScreen";
import type { TelegramProfile } from "../utils/telegram";

interface LoginGateProps {
  isLoggedIn: boolean;
  isAuthHydrated: boolean;
  onLogin: (tokens: {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  }) => void;
  onTelegramLogin?: (profile: TelegramProfile) => void;
}

export function LoginGate({
  isLoggedIn,
  isAuthHydrated,
  onLogin,
  onTelegramLogin,
}: LoginGateProps) {
  // P2-04-9: isLoggedIn=false is ambiguous before useAuth's hydrate effect has
  // run — a cold start with a saved session would paint this overlay for at
  // least one frame. Stay hidden until hydration has settled.
  // isLoggedIn is the two-source OR (Google connected || Telegram connected),
  // so the gate only appears once no source remains.
  if (!isAuthHydrated || isLoggedIn) return null;
  return (
    <LoginScreen
      onLogin={onLogin}
      {...(onTelegramLogin ? { onTelegramLogin } : {})}
    />
  );
}
