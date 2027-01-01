import Constants from "expo-constants";
import * as Match from "effect/Match";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE = Match.value(appVariant).pipe(
  Match.when("development", () =>
    require("../../../../assets/dev/blueprint-web-apple-touch-180.png"),
  ),
  Match.when("preview", () =>
    require("../../../../assets/nightly/nightly-web-apple-touch-180.png"),
  ),
  Match.orElse(() => require("../../../../assets/prod/t3-black-web-apple-touch-180.png")),
);
