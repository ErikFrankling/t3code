import { describeInputDevice, type InputSource } from "@t3tools/contracts/inputSource";

import { APP_VERSION } from "./branding";
import { clientPresentationMetadata } from "./connection/clientMetadata";
import { isHostedStaticApp } from "./hostedPairing";
import { usePrimaryEnvironment } from "./state/environments";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The machine is only known when the client runs next to its primary server: the
 * desktop app, or a browser pointed at localhost. A browser on another machine
 * cannot say which one it is on.
 */
export function inputDeviceName(primaryEnvironmentLabel: string | undefined): string {
  const metadata = clientPresentationMetadata({
    appVersion: APP_VERSION,
    hosted: isHostedStaticApp(),
    identity: {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    },
    desktopBridge: window.desktopBridge,
  });
  const desktop = metadata.surface === "desktop";
  return describeInputDevice({
    surface: desktop ? "desktop" : "web",
    ...(metadata.deviceType === "mobile"
      ? { handheld: "phone" as const }
      : metadata.deviceType === "tablet"
        ? { handheld: "tablet" as const }
        : {}),
    hostLabel:
      desktop || LOOPBACK_HOSTS.has(window.location.hostname) ? primaryEnvironmentLabel : undefined,
  });
}

export function useInputDevice(): string {
  return inputDeviceName(usePrimaryEnvironment()?.label);
}

export function typedInputSource(device: string): InputSource {
  return { device, method: "typed" };
}
