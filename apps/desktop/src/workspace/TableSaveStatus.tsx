export default function TableSaveStatus({saving, failed, message}: {saving: boolean; failed: boolean; message?: string}) {
  if (!saving && !failed) return null;
  const error = failed && !saving;
  return <span className={`tt-row-save-state${error ? " is-error" : ""}`} role="status">
    {error ? message || "保存未成功，输入已保留" : "正在保存…"}
  </span>;
}
