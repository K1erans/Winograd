import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { getPropertyName } from "../utils.ts";

const RuleOptions = Schema.Struct({
  allowRawClientAccess: Schema.optional(Schema.Boolean),
  allowGuardInstallation: Schema.optional(Schema.Boolean),
});

const decodeRuleOptions = Schema.decodeUnknownOption(RuleOptions);

const readOptions = (options: ReadonlyArray<unknown>) =>
  Option.match(decodeRuleOptions(options[0]), {
    onNone: () => ({ allowRawClientAccess: false, allowGuardInstallation: false }),
    onSome: (parsed) => ({
      allowRawClientAccess: parsed.allowRawClientAccess === true,
      allowGuardInstallation: parsed.allowGuardInstallation === true,
    }),
  });

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep raw RPC access and permission guard installation inside their shared boundaries.",
    },
    schema: [
      {
        type: "object",
        properties: {
          allowRawClientAccess: {
            type: "boolean",
            description: "Permit .client access for non-RPC clients in the configured files.",
          },
          allowGuardInstallation: {
            type: "boolean",
            description: "Permit installing RpcPermissionGuard in a reviewed command boundary.",
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ allowRawClientAccess: false, allowGuardInstallation: false }],
  },
  create(context) {
    const { allowRawClientAccess, allowGuardInstallation } = readOptions(context.options);

    const report = (node: NonNullable<Parameters<typeof context.report>[0]["node"]>) =>
      context.report({
        node,
        message:
          "Use permission-aware environment commands. Raw RPC access and RpcPermissionGuard belong in the shared RPC/command boundary.",
      });

    return {
      ImportDeclaration(node) {
        if (!Predicate.isString(node.source.value)) return;
        const source = node.source.value;

        if (/(?:^|\/)rpc\/protocol(?:\.ts)?$/.test(source) && node.importKind !== "type")
          report(node);

        if (
          !allowGuardInstallation &&
          /(?:^|\/)rpc(?:\/(?:client|index)(?:\.ts)?)?$/.test(source)
        ) {
          for (const specifier of node.specifiers) {
            if (
              specifier.type === "ImportSpecifier" &&
              Option.getOrNull(getPropertyName(specifier.imported)) === "RpcPermissionGuard"
            )
              report(specifier);
          }
        }
      },
      VariableDeclarator(node) {
        if (allowRawClientAccess || node.id.type !== "ObjectPattern") return;

        for (const property of node.id.properties) {
          if (
            property.type === "Property" &&
            Option.getOrNull(getPropertyName(property.key)) === "client"
          )
            report(property);
        }
      },
      MemberExpression(node) {
        const property = Option.getOrNull(getPropertyName(node.property));

        if (!allowGuardInstallation && property === "RpcPermissionGuard") report(node);

        if (!allowRawClientAccess && property === "client") report(node);
      },
    };
  },
});
