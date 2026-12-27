import { ActiveDictationStatus } from "../chat/components/composer-dictation-status.tsx";
import type { NewSessionDictationControl } from "./composer-dictation-control.ts";

export function NewSessionDictationStatus(props: {
  control: NewSessionDictationControl;
  renderRevision?: object;
}) {
  // 11.10 folds the fork's renderComposerDictationStatusSolid into ActiveDictationStatus.
  return (
    <ActiveDictationStatus
      readDictation={() => {
        void props.renderRevision;
        return props.control.controller;
      }}
    />
  );
}
