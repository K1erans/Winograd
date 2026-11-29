import Constants from "expo-constants";
import { Match } from "effect";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE = Match.value(appVariant).pipe(
  Match.when("development", () => require("../../../../assets/dev/blueprint-ios-1024.png")),
  Match.when("preview", () => require("../../../../assets/nightly/nightly-ios-1024.png")),
  Match.orElse(() => require("../../../../assets/prod/black-ios-1024.png")),
);
