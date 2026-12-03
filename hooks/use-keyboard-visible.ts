import { useEffect, useState } from "react";
import { Keyboard } from "react-native";

/** Whether the on-screen keyboard is up (iOS "will" events, so layout moves with it) */
export function useKeyboardVisible() {
  const [visible, setVisible] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    const show = Keyboard.addListener("keyboardWillShow", () => setVisible(true));
    const hide = Keyboard.addListener("keyboardWillHide", () => setVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return visible;
}
