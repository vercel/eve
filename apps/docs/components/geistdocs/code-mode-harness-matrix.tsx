import type { JSX } from "react";
import { codeModeHarnessComparison } from "@/lib/geistdocs/code-mode-diagrams";

/**
 * Semantic comparison table highlighting what eve code mode offers
 * compared with a standard tool-calling loop and stateless code runners.
 */
export function CodeModeHarnessMatrix(): JSX.Element {
  return (
    <figure
      aria-label="Comparison of standard tool loops, stateless code runners, and eve code mode"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100 text-sm leading-normal"
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[600px] border-collapse text-left text-xs leading-5">
          <caption className="sr-only">
            Comparison of standard tool loops, stateless code runners, and eve code mode
          </caption>
          <thead className="border-gray-alpha-400 border-b bg-background-200 text-gray-900">
            <tr>
              <th className="px-4 py-2.5 font-medium" scope="col">
                Capability
              </th>
              <th className="px-4 py-2.5 font-medium" scope="col">
                Standard loop
              </th>
              <th className="px-4 py-2.5 font-medium" scope="col">
                Stateless runner
              </th>
              <th className="px-4 py-2.5 font-semibold text-gray-1000" scope="col">
                eve code mode
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-alpha-400">
            {codeModeHarnessComparison.map((row) => (
              <tr key={row.id}>
                <th className="px-4 py-3 align-baseline font-medium text-gray-1000" scope="row">
                  {row.feature}
                </th>
                <td className="px-4 py-3 align-baseline text-gray-900">{row.standardLoop}</td>
                <td className="px-4 py-3 align-baseline text-gray-900">{row.statelessRunner}</td>
                <td className="px-4 py-3 align-baseline font-medium text-gray-1000">
                  {row.eveCodeMode}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}
