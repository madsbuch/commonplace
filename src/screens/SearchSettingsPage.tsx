import { useState } from "react";
import { InfoButton } from "../components/InfoButton";
import { BackToSettings } from "../components/SettingsRows";
import { messageOf, useNotedProblem } from "../lib/diagnostics";
import {
  downloadEmbeddingModel,
  removeEmbeddingModel,
  runLibraryIndexing,
  runsEmbeddings,
  useEmbeddingModel,
  useIndexingState,
  useSearchCoverage,
} from "../lib/librarySearch";
import { megabytes } from "../lib/voiceModel";
import "./AiScreens.css";

// Spec: APP-8, APP-9, SRCH-4, SRCH-6, SRCH-7
/** Settings → Library search: full-text & semantic index coverage and desktop embedding model management. */
export default function SearchSettingsPage() {
  const desktop = runsEmbeddings();
  const { status, problem } = useEmbeddingModel();
  const coverage = useSearchCoverage();
  const indexing = useIndexingState();
  // Spec: DIAG-1
  const [error, setError] = useNotedProblem("search");
  const [removing, setRemoving] = useState(false);
  const shown = error ?? problem;

  const modelLine = !desktop
    ? "Semantic embeddings are computed on your computers. This phone searches offline using the full-text index."
    : status === null
      ? null
      : status.present
        ? `The embedding model is on this computer (${megabytes(status.bytes)}).`
        : status.downloading
          ? `Downloading the embedding model: ${megabytes(status.received)} of ${megabytes(status.bytes)}`
          : status.received > 0
            ? `The download stopped at ${megabytes(status.received)} of ${megabytes(status.bytes)}.`
            : "The embedding model isn't on this computer yet.";

  const needsWork =
    desktop &&
    indexing.phase === "idle" &&
    coverage !== null &&
    (coverage.pdfTextItems < coverage.pdfItems || (status?.present === true && coverage.embeddedItems < coverage.totalItems));

  return (
    <div className="screen ai-screen">
      <BackToSettings />
      <div className="with-info">
        <h1>Library search</h1>
        {/* Spec: APP-9 */}
        <InfoButton title="Library search">
          <p>
            Full-text search runs offline on every device across titles, authors, institutions, tables of contents, HTML versions,
            Hacker News threads, and PDF pages extracted by your computers.
          </p>
          <p>
            On a computer, you can also download an on-device embedding model (multilingual-e5-small, supporting English, Danish
            and 98 other languages) to combine meaning-based search with keyword search. Nothing leaves your devices other than
            downloading the model and syncing with your own devices.
          </p>
          <p>
            Phones never download or run the embedding model; they stay light and search offline over all synced text, including PDF
            text extracted by your computers.
          </p>
          <p>
            The download is about {status ? megabytes(status.bytes) : "135 MB"}, from Hugging Face; it verifies every file&apos;s
            checksum and carries on where it stopped if the connection drops.
          </p>
        </InfoButton>
      </div>

      {coverage ? (
        <section className="ai-section">
          <p className="lean-setting-line">
            {coverage.totalItems === 0
              ? "No items in the library yet."
              : coverage.pdfItems > 0
                ? `Full-text search: ${coverage.pdfTextItems} of ${coverage.pdfItems} ${coverage.pdfItems === 1 ? "PDF" : "PDFs"} extracted · ${coverage.totalItems} ${coverage.totalItems === 1 ? "item" : "items"} in all.`
                : `Full-text search ready across ${coverage.totalItems} ${coverage.totalItems === 1 ? "item" : "items"}.`}
          </p>
          {coverage.totalItems > 0 ? (
            <p className="lean-setting-line">
              Semantic embeddings: {coverage.embeddedItems} of {coverage.totalItems} {coverage.totalItems === 1 ? "item" : "items"} indexed.
            </p>
          ) : null}
          {indexing.phase !== "idle" ? (
            <p className="lean-setting-line">
              {indexing.phase === "extracting" ? "Extracting PDF text" : "Computing embeddings"} ({indexing.done + 1} of{" "}
              {indexing.total}): {indexing.currentTitle}
            </p>
          ) : null}
          {needsWork ? (
            <div className="ai-row">
              <button type="button" className="ai-button ghost" onClick={() => void runLibraryIndexing()}>
                Index library now
              </button>
            </div>
          ) : null}
        </section>
      ) : null}

      {modelLine !== null ? (
        <section className="ai-section">
          <p className="lean-setting-line">{modelLine}</p>
          {desktop && status ? (
            status.downloading ? (
              <progress className="voice-download" max={status.bytes} value={status.received} aria-label="The download" />
            ) : status.present ? (
              <div className="ai-row">
                <button
                  type="button"
                  className="ai-button ghost"
                  disabled={removing}
                  onClick={() => {
                    setRemoving(true);
                    setError(null);
                    removeEmbeddingModel()
                      .catch((e: unknown) => setError(messageOf(e)))
                      .finally(() => setRemoving(false));
                  }}
                >
                  Remove it from this computer
                </button>
              </div>
            ) : (
              <div className="ai-row">
                <button
                  type="button"
                  className="ai-button"
                  onClick={() => {
                    setError(null);
                    void downloadEmbeddingModel();
                  }}
                >
                  {status.received > 0 ? "Carry on downloading" : `Download the embedding model (${megabytes(status.bytes)})`}
                </button>
              </div>
            )
          ) : null}
          {shown ? <p className="ai-error">{shown}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
