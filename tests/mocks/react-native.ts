type Listener = (state: string) => unknown;
const listeners = new Set<Listener>();

export const AppState = {
  currentState: "active",
  addEventListener: (_event: "change", listener: Listener) => {
    listeners.add(listener);
    return { remove: () => void listeners.delete(listener) };
  },
  /** Test helper: the app goes to the foreground or background */
  emit: (state: string) => [...listeners].map((listener) => listener(state)),
};

export const Platform = { OS: "ios" };
