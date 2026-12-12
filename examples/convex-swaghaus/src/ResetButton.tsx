import { useMutation } from "convex/react";
import { api } from "../convex/_generated/api";

export function ResetButton() {
  const reset = useMutation(api.items.reset);

  return (
    <button type="button" className="btn" onClick={() => reset()}>
      Reset app
    </button>
  );
}
