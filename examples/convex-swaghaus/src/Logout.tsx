import { useAuth } from "@workos-inc/authkit-react";

export function Logout() {
  const { signOut } = useAuth();
  return (
    <button type="button" className="btn" onClick={signOut}>
      Log out
    </button>
  );
}
