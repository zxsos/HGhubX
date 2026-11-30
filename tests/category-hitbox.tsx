import { createRoot } from "react-dom/client";
import { AppProvider, useStore } from "../src/shared/model/store";
import Category from "../src/features/category/Category";
import "../src/index.css";

function StackProbe() {
  const { stack } = useStore();
  const names = stack.map(page => "name" in page ? page.name : page.kind).join("|");
  return <div data-test-stack={stack.map(page => page.kind).join("|")} data-test-stack-names={names} />;
}

const wide = new URLSearchParams(window.location.search).has("wide");

createRoot(document.querySelector("#root")!).render(
  <AppProvider>
    <Category wide={wide} active={true} />
    <StackProbe />
  </AppProvider>,
);
