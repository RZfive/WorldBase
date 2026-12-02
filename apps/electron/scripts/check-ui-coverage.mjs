import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@vue/compiler-sfc";

const root = path.resolve(fileURLToPath(new URL("../src", import.meta.url)));
const files = [];
function collect(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(file);
    else if (file.endsWith(".vue")) files.push(file);
  }
}
collect(root);
const business = files.filter((file) => !file.includes("/components/ui/"));
const counts = {
  businessComponents: business.length,
  styledComponents: 0,
  buttons: 0,
  switches: 0,
  inputWrappers: 0,
  nativeButtonsWithRefs: 0,
  inputs: 0,
  checkboxes: 0,
  radios: 0,
  selectsEnhanced: 0,
  textareas: 0,
  selects: 0,
  dialogs: 0,
  floatingPanels: 0,
};
const violations = [];
const expected = {
  button: "UiButton",
  input: "UiInput",
  textarea: "UiTextarea",
  select: "UiNativeSelect",
};
for (const file of business) {
  const source = fs.readFileSync(file, "utf8");
  const { descriptor, errors } = parse(source, { filename: file });
  assert.equal(errors.length, 0, file);
  if (descriptor.styles.length) {
    counts.styledComponents++;
    for (const style of descriptor.styles) {
      if (
        !style.content.includes("@reference") ||
        !style.content.includes("@apply")
      )
        violations.push(`${path.relative(root, file)}: styles bypass Tailwind`);
    }
  }
  function visit(node, parent) {
    if (node.type === 1) {
      if (node.tag === "UiButton") {
        counts.buttons++;
        if (
          node.props.some(
            (prop) =>
              prop.type === 6 &&
              prop.name === "variant" &&
              prop.value?.content === "custom",
          )
        )
          violations.push(
            `${path.relative(root, file)}: unstyled custom button`,
          );
      }
      if (node.tag === "UiInput") counts.inputWrappers++;
      if (node.tag === "UiSwitch") counts.switches++;
      if (node.tag === "UiCheckbox") counts.checkboxes++;
      if (node.tag === "UiRadio") counts.radios++;
      if (node.tag === "UiNativeSelect") counts.selectsEnhanced++;
      if (node.tag === "UiDialogFrame") counts.dialogs++;
      if (node.tag === "UiFloatingSurface") counts.floatingPanels++;
      if (Object.hasOwn(expected, node.tag)) {
        if (
          parent?.tag !==
            (node.tag === "input" &&
            node.props.some(
              (prop) =>
                prop.type === 6 &&
                prop.name === "type" &&
                prop.value?.content === "checkbox",
            )
              ? "UiCheckbox"
              : node.tag === "input" &&
                  node.props.some(
                    (prop) =>
                      prop.type === 6 &&
                      prop.name === "type" &&
                      prop.value?.content === "radio",
                  )
                ? "UiRadio"
                : expected[node.tag]) ||
          !parent.props.some(
            (prop) => prop.type === 6 && prop.name === "as-child",
          )
        ) {
          violations.push(
            `${path.relative(root, file)}:${node.loc.start.line}: uncomposed ${node.tag}`,
          );
        }
        if (node.tag === "button") counts.nativeButtonsWithRefs++;
        else counts[`${node.tag}s`]++;
      }
    }
    for (const child of node.children || []) visit(child, node);
  }
  visit(descriptor.template?.ast || {}, null);
}
assert.deepEqual(
  violations,
  [],
  "Business controls and styled SFCs must use the shared UI layer",
);
assert.ok(
  counts.buttons > 0 && counts.inputs > 0 && counts.dialogs > 0,
  "Coverage scan must find business controls",
);
console.log(JSON.stringify(counts, null, 2));
console.log(
  "All business controls use styled shared components; all styled business SFCs use Tailwind.",
);
