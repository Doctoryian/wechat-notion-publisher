import { DraftEditorWorkspace } from "../../components/draft-editor-workspace";

export default async function EditorDraftPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <DraftEditorWorkspace draftId={decodeURIComponent(id)} />;
}
