import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";

const ciPath = resolve(import.meta.dir, "../../.github/workflows/ci.yml");
const action = "nickderobertis/onebudgetspec-github-action";

type Concurrency = { group: string };
type Step = { uses?: string; if?: string; with?: Record<string, unknown> };
type BudgetsJob = { if?: string; concurrency: Concurrency; steps: Step[] };
type Workflow = {
  name: string;
  on: { push?: { branches?: string[] } };
  concurrency: Concurrency;
  jobs: { budgets: BudgetsJob };
};
/** The `github` context fields a run of ci.yml may group itself by. */
type Run = { event_name: string; ref: string; sha: string; pullRequest?: number };

const pushToMain = (sha: string): Run => ({ event_name: "push", ref: "refs/heads/main", sha });
const pushToPullRequest = (pullRequest: number, sha: string): Run => ({
  event_name: "pull_request",
  ref: `refs/pull/${pullRequest}/merge`,
  sha,
  pullRequest,
});

const text = (key: string, value: string) => ({ key, value: new data.StringData(value) });

/** The group GitHub gives a run, by GitHub's own expression evaluator. */
function groupOf({ group }: Concurrency, workflow: string, run: Run): string {
  const event = new data.Dictionary();
  if (run.pullRequest !== undefined) {
    const number = { key: "number", value: new data.NumberData(run.pullRequest) };
    event.add("pull_request", new data.Dictionary(number));
  }
  const github = new data.Dictionary(
    text("workflow", workflow),
    text("event_name", run.event_name),
    text("ref", run.ref),
    text("sha", run.sha),
    { key: "event", value: event },
  );
  const contexts = new data.Dictionary({ key: "github", value: github });
  return group.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) => {
    const parsed = new Parser(new Lexer(expression).lex().tokens, ["github"], []).parse();
    return new Evaluator(parsed, contexts).evaluate().coerceString();
  });
}

/** Every way ci.yml would lose a push to main's budget results, or stop saving them. */
function historyProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  const { budgets } = workflow.jobs;
  const levels = { workflow: workflow.concurrency, "budgets job": budgets.concurrency };
  for (const [level, concurrency] of Object.entries(levels)) {
    const group = (run: Run) => groupOf(concurrency, workflow.name, run);
    if (group(pushToMain("aaa")) === group(pushToMain("bbb"))) {
      problems.push(`${level}: two pushes to main share a group`);
    }
    if (group(pushToPullRequest(7, "aaa")) !== group(pushToPullRequest(7, "bbb"))) {
      problems.push(`${level}: two pushes to one pull request get two groups`);
    }
    if (group(pushToPullRequest(7, "aaa")) === group(pushToPullRequest(8, "bbb"))) {
      problems.push(`${level}: two pull requests share a group`);
    }
  }

  if (!workflow.on.push?.branches?.includes("main")) problems.push("no trigger on push to main");
  // The jobs it needs are skipped on a push, which skips any job not run `always()`.
  if (budgets.if !== "always()") problems.push("the budgets job is not run always()");
  const step = budgets.steps.find(({ uses }) => uses?.startsWith(`${action}@`));
  if (!step) return [...problems, "no step runs the budget action"];
  if (step.uses !== `${action}@v1`) problems.push("the budget action is not taken at @v1");
  if (step.if !== undefined) problems.push("the budget action runs conditionally");
  const inputs = step.with ?? {};
  if ("collect-only" in inputs) problems.push("the budget action is given collect-only");
  if ("history-artifact-name" in inputs && !inputs["history-artifact-name"]) {
    problems.push("the budget action is given an empty history-artifact-name");
  }
  return problems;
}

/** The real workflow, with its budget action given `inputs` as well. */
function ciWorkflow(inputs: Record<string, unknown> = {}): Workflow {
  // The parser returns `unknown`; a workflow missing any of this shape throws in every test.
  const workflow = Bun.YAML.parse(readFileSync(ciPath, "utf8")) as Workflow;
  for (const step of workflow.jobs.budgets.steps) {
    if (step.uses?.startsWith(`${action}@`)) step.with = { ...step.with, ...inputs };
  }
  return workflow;
}

function regroup(concurrency: Concurrency, from: string, to: string): void {
  concurrency.group = concurrency.group.replace(from, to);
}

test("every push to main saves its own budget results", () => {
  expect(historyProblems(ciWorkflow())).toEqual([]);
});

test("grouping the workflow by branch is refused", () => {
  const workflow = ciWorkflow();
  regroup(workflow.concurrency, "github.sha", "github.ref");
  expect(historyProblems(workflow)).toEqual(["workflow: two pushes to main share a group"]);
});

test("grouping the budgets job by branch is refused", () => {
  const workflow = ciWorkflow();
  regroup(workflow.jobs.budgets.concurrency, "github.sha", "github.ref");
  expect(historyProblems(workflow)).toEqual(["budgets job: two pushes to main share a group"]);
});

test("grouping pull requests by commit is refused", () => {
  const workflow = ciWorkflow();
  regroup(workflow.concurrency, "github.event.pull_request.number || ", "");
  expect(historyProblems(workflow)).toEqual([
    "workflow: two pushes to one pull request get two groups",
  ]);
});

test("a budgets job skipped on a push to main is refused", () => {
  const workflow = ciWorkflow();
  workflow.on = {};
  workflow.jobs.budgets.if = "github.event_name == 'pull_request'";
  expect(historyProblems(workflow)).toEqual([
    "no trigger on push to main",
    "the budgets job is not run always()",
  ]);
});

test.each([
  [{ "collect-only": "true" }, "the budget action is given collect-only"],
  [{ "history-artifact-name": "" }, "the budget action is given an empty history-artifact-name"],
])("the input %j is refused", (inputs, problem) => {
  expect(historyProblems(ciWorkflow(inputs))).toEqual([problem]);
});
