import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 80 / 56;

  return (
    <Svg
      accessibilityLabel="Winograd"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 0 80 56"
    >
      <ThemedPath
        d="M2 4H14L23 36L34 4H46L57 36L66 4H78L64 52H52L40 18L28 52H16L2 4Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
