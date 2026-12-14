import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Card, Empty, Form, Input, Modal, Popconfirm, Progress, Space, Typography, message } from "antd";
import {ConfiguredSystemTable,type SystemColumn} from "../workspace/SortableSystemTable";
import { createProject, deleteProject, listProjects, renameProject, setProjectDescription } from "../api/projects";
import type { Project } from "../api/types";

type ProjectForm = { name: string; description: string };
export function ProjectsPage({ onOpen }: { onOpen: (id: string) => void }) {
  const [rows, setRows] = useState<Project[]>([]); const [loading, setLoading] = useState(false); const [saving, setSaving] = useState(false); const [editing, setEditing] = useState<Project | null>(null); const [open, setOpen] = useState(false); const [form] = Form.useForm<ProjectForm>();
  const reload = useCallback(async () => { setLoading(true); try { setRows(await listProjects()); } catch (e) { message.error((e as Error).message); } finally { setLoading(false); } }, []);
  useEffect(() => { void reload(); }, [reload]);
  const showCreate = () => { setEditing(null); form.resetFields(); form.setFieldsValue({ name: "", description: "" }); setOpen(true); };
  const showEdit = (p: Project) => { setEditing(p); form.setFieldsValue({ name: p.name, description: p.description ?? "" }); setOpen(true); };
  const submit = async () => { const v = await form.validateFields(); setSaving(true); try { if (editing) { await renameProject(editing.id, v.name.trim()); try { await setProjectDescription(editing.id, v.description.trim() || null); } catch (e) { message.error(`名称已更新，但说明更新失败：${(e as Error).message}。正在重新读取项目状态。`); await reload(); return; } message.success("项目已更新"); } else { await createProject(v.name.trim(), v.description.trim() || null); message.success("项目已创建"); } setOpen(false); await reload(); } catch (e) { message.error((e as Error).message); } finally { setSaving(false); } };
  const columns: SystemColumn<Project>[] = [
    { dataType: "文本", title: "项目", dataIndex: "name", render: (name: string, p) => <Button type="link" className="project-name" onClick={() => onOpen(p.id)}>{name}</Button> },
    { dataType: "文本", title: "说明", dataIndex: "description", render: (v: string | null) => v || <Typography.Text type="secondary">尚无说明</Typography.Text> },
    { key: "progress", dataType: "进度条", title: "进度", render: (_, p) => <div className="progress-cell"><Progress percent={p.task_count ? Math.round(p.done_count / p.task_count * 100) : 0} size="small"/><Typography.Text type="secondary">{p.done_count}/{p.task_count} 项</Typography.Text></div> },
    { key: "actions", dataType: "操作按钮", title: "操作", width: 180, render: (_, p) => <Space><Button type="link" onClick={() => showEdit(p)}>编辑</Button><Popconfirm title={`从列表移除“${p.name}”？`} description="项目将从列表移除。" okText="从列表移除" okButtonProps={{ danger: true }} cancelText="取消" onConfirm={async () => { try { await deleteProject(p.id); message.success("项目已从列表移除"); await reload(); } catch (e) { message.error((e as Error).message); } }}> <Button type="link" danger>删除</Button></Popconfirm></Space> },
  ];
  return <div className="page-stack"><div className="page-heading"><div><Typography.Title level={3}>项目</Typography.Title><Typography.Text type="secondary">把日常工作整理到清晰的项目空间里。</Typography.Text></div><Button type="primary" onClick={showCreate}>新建项目</Button></div><Alert type="info" showIcon message="本机数据" description="项目保存在本机数据库中；目前尚未实现跨设备同步。"/><Card className="surface-card"><ConfiguredSystemTable scope="legacy-projects" rowKey="id" loading={loading} dataSource={rows} columns={columns} pagination={{ pageSize: 8, hideOnSinglePage: true }} locale={{ emptyText: <Empty description="还没有项目，创建一个开始安排工作。"/> }}/></Card><Modal title={editing ? "编辑项目" : "创建项目"} open={open} okText={editing ? "保存" : "创建"} cancelText="取消" confirmLoading={saving} okButtonProps={{ disabled: saving }} onCancel={() => setOpen(false)} onOk={() => void submit()}><Form form={form} layout="vertical"><Form.Item name="name" label="项目名称" rules={[{ required: true, whitespace: true, message: "请输入项目名称" }]}><Input maxLength={80}/></Form.Item><Form.Item name="description" label="说明"><Input.TextArea rows={3} maxLength={500}/></Form.Item></Form></Modal></div>;
}
