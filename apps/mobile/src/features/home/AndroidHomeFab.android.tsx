import { useEffect, useRef, useState, type ComponentProps } from "react";
import {
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ScrollComposeButton } from "../../components/ScrollComposeButton.android";
import {
  androidHomeFabPosition,
  type AndroidHomeFabLayout as SharedAndroidHomeFabLayout,
} from "./AndroidHomeFab.shared";
import { useWorkspaceState } from "../../state/workspace";
import { FabScrollContext, FabTopContext } from "./FabScrollContext";
import { updateFabScroll } from "./fab-scroll";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import {
  WorkspaceTabsContext,
  useWorkspaceTabControls,
} from "../layout/workspace/WorkspaceTabsContext";
import { FLOATING_TABS, floatingTabsMetrics } from "../layout/workspace/floating-workspace-tabs";
import { useEnabledNavigationTabs } from "../layout/workspace/navigation-tabs";
import {
  useAppearancePreferences,
  useAndroidFloatingTabs,
} from "../settings/appearance/AppearancePreferencesProvider";
import { setFloatingButtonTop } from "../voice-input/floatingClearance";

export function AndroidHomeFabLayout(props: ComponentProps<typeof SharedAndroidHomeFabLayout>) {
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const insets = useSafeAreaInsets();
  const { appearance } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const [layoutWidth, setLayoutWidth] = useState<number | null>(null);
  const { state } = useWorkspaceState();
  const [expanded, setExpanded] = useState(true);
  const { scale, fabSize } = useAndroidControlSizing();
  const enabledTabs = useEnabledNavigationTabs();
  const barWidth =
    layoutWidth === null
      ? undefined
      : layoutWidth - (Math.max(insets.left, FLOATING_TABS.edge) - FLOATING_TABS.edge);
  const size = floatingTabsEnabled
    ? floatingTabsMetrics(enabledTabs.length + 1, scale, fabSize, barWidth).height
    : fabSize;
  const workspace = useWorkspaceTabControls();
  const bottomClearance = insets.bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + size;
  const context = floatingTabsEnabled && workspace ? { ...workspace, bottomClearance } : workspace;
  const scrollState = useRef({ anchor: 0, expanded: true });
  const containerRef = useRef<ViewInstance>(null);
  const [containerBottom, setContainerBottom] = useState<number | null>(null);
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const next = updateFabScroll(
      scrollState.current,
      contentOffset.y,
      contentSize.height - layoutMeasurement.height,
    );
    if (next.expanded !== scrollState.current.expanded) setExpanded(next.expanded);
    scrollState.current = next;
  };

  const showFab =
    !props.disabled &&
    (!props.sidebar || floatingTabsEnabled) &&
    state.hasConnections &&
    layoutWidth !== null;
  const fabPosition = androidHomeFabPosition(insets.bottom, props.sidebar);
  // Floating navigation already reports its row, FAB included, through bottomClearance.
  const fabTop = showFab && !floatingTabsEnabled ? fabPosition.bottom + size : undefined;
  const fabStyle = floatingTabsEnabled
    ? {
        right: FLOATING_TABS.edge,
        bottom: insets.bottom + FLOATING_TABS.bottom,
      }
    : fabPosition;
  // Where the button starts in the window, so the dictation pill stays above it.
  const fabWindowTop =
    showFab && containerBottom !== null ? containerBottom - fabStyle.bottom - size : null;
  useEffect(() => {
    setFloatingButtonTop(fabWindowTop);
    return () => setFloatingButtonTop(null);
  }, [fabWindowTop]);

  // Remount only the FAB when its font or pane changes to clear the cached expanded width.
  // Floating navigation shares this row; Material split views put New thread in the rail.
  return (
    <View
      ref={containerRef}
      className="flex-1"
      onLayout={(event) => {
        setLayoutWidth(event.nativeEvent.layout.width);
        // Measured here, not on the button: the native button has no size of its
        // own inside a wrapper and vanishes.
        containerRef.current?.measureInWindow((_x, y, _width, height) =>
          setContainerBottom(y + height),
        );
      }}
    >
      <WorkspaceTabsContext value={context}>
        <FabScrollContext value={onScroll}>
          <FabTopContext value={fabTop}>{props.children}</FabTopContext>
        </FabScrollContext>
      </WorkspaceTabsContext>
      {showFab ? (
        <ScrollComposeButton
          key={`${appearance.baseFontSize}:${fontScale}:${layoutWidth}`}
          size={size}
          expanded={floatingTabsEnabled ? false : expanded}
          onPress={props.onStartNewTask}
          className="absolute"
          style={fabStyle}
        />
      ) : null}
    </View>
  );
}
