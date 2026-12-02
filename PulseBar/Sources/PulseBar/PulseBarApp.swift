import AppKit
import PulseBarCore
import SwiftUI

@main
struct PulseBarApp: App {
    @StateObject private var store = MonitorStore()

    init() {
        NSApplication.shared.setActivationPolicy(.accessory)
    }

    var body: some Scene {
        MenuBarExtra {
            MenuBarContentView(store: store)
                .frame(width: 360)
        } label: {
            MenuBarLabelView(store: store)
        }
        .menuBarExtraStyle(.window)
    }
}

private struct MenuBarLabelView: View {
    @ObservedObject var store: MonitorStore

    var body: some View {
        HStack(spacing: 4) {
            if store.failedCount > 0 {
                Image(systemName: "exclamationmark.triangle.fill")
                Text("\(store.failedCount)")
            } else if store.changedCount > 0 {
                Image(systemName: "bell.badge.fill")
                Text("\(store.changedCount)")
            } else {
                Image(systemName: "waveform.path.ecg")
            }
        }
    }
}

private struct MenuBarContentView: View {
    @ObservedObject var store: MonitorStore
    @State private var isAdding = false

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if isAdding {
                AddMonitorForm(store: store, isPresented: $isAdding)
            } else {
                monitorList
                Divider()
                footerBar
            }
        }
    }

    private var headerBar: some View {
        HStack {
            HStack(spacing: 6) {
                Image(systemName: "waveform.path.ecg")
                    .foregroundStyle(.tint)
                Text("PulseBar")
                    .font(.headline)
                statusSummaryBadge
            }

            Spacer()

            if !isAdding {
                Button {
                    Task { await store.refreshAll() }
                } label: {
                    if store.isRefreshing {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .buttonStyle(.borderless)
                .help("立即检查全部")

                Button {
                    NSApplication.shared.activate(ignoringOtherApps: true)
                    isAdding = true
                } label: {
                    Image(systemName: "plus")
                }
                .buttonStyle(.borderless)
                .help("添加监控项")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    @ViewBuilder
    private var statusSummaryBadge: some View {
        if store.failedCount > 0 {
            Text("\(store.failedCount) 异常")
                .font(.caption2.weight(.medium))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Color.red.opacity(0.15))
                .foregroundStyle(.red)
                .clipShape(Capsule())
        } else if store.changedCount > 0 {
            Text("\(store.changedCount) 更新")
                .font(.caption2.weight(.medium))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Color.blue.opacity(0.15))
                .foregroundStyle(.blue)
                .clipShape(Capsule())
        } else {
            Text("\(store.activeCount) 运行中")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var monitorList: some View {
        if store.items.isEmpty {
            VStack(spacing: 8) {
                Image(systemName: "tray")
                    .font(.title2)
                    .foregroundStyle(.secondary)
                Text("暂无监控项，点击右上角 + 添加")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 32)
        } else {
            ScrollView {
                LazyVStack(spacing: 6) {
                    ForEach(store.items) { item in
                        MonitorRowView(item: item, store: store)
                    }
                }
                .padding(10)
            }
            .frame(maxHeight: 340)
        }
    }

    private var footerBar: some View {
        HStack {
            Text("每项按独立间隔自动检查")
                .font(.caption2)
                .foregroundStyle(.tertiary)
            Spacer()
            Button("退出") {
                NSApplication.shared.terminate(nil)
            }
            .buttonStyle(.borderless)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }
}

private struct MonitorRowView: View {
    let item: MonitorItem
    let store: MonitorStore

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle()
                    .fill(indicatorColor)
                    .frame(width: 8, height: 8)

                Text(item.name)
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                    .foregroundStyle(item.isEnabled ? .primary : .secondary)

                Text(item.kind.title)
                    .font(.system(size: 10))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Color.secondary.opacity(0.12))
                    .foregroundStyle(.secondary)
                    .clipShape(RoundedRectangle(cornerRadius: 4))

                Spacer()

                rowActions
            }

            HStack {
                Text(item.message)
                    .font(.caption)
                    .foregroundStyle(messageColor)
                    .lineLimit(1)

                Spacer()

                if let checkedAt = item.lastCheckedAt {
                    Text(checkedAt, style: .time)
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
            }

            if item.isEnabled && item.state == .changed {
                HStack(spacing: 8) {
                    Button("打开网页并确认") {
                        store.acknowledgeChange(id: item.id, openInBrowser: true)
                    }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)

                    Button("仅标为已读") {
                        store.acknowledgeChange(id: item.id, openInBrowser: false)
                    }
                    .controlSize(.small)
                    .buttonStyle(.bordered)
                }
                .padding(.top, 2)
            }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.7))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private var rowActions: some View {
        HStack(spacing: 6) {
            if item.kind == .webKeyword || item.kind == .webChange {
                Button {
                    store.openTargetURL(item.target)
                } label: {
                    Image(systemName: "safari")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .help("在浏览器打开")
            }

            Button {
                store.toggleEnabled(id: item.id)
            } label: {
                Image(systemName: item.isEnabled ? "pause.circle" : "play.circle")
                    .font(.caption)
            }
            .buttonStyle(.borderless)
            .help(item.isEnabled ? "暂停监控" : "恢复监控")

            Button {
                store.delete(id: item.id)
            } label: {
                Image(systemName: "trash")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.borderless)
            .help("删除")
        }
    }

    private var indicatorColor: Color {
        guard item.isEnabled else { return .gray.opacity(0.4) }
        switch item.state {
        case .ok: return .green
        case .changed: return .blue
        case .failed: return .red
        case .unknown: return .orange
        }
    }

    private var messageColor: Color {
        guard item.isEnabled else { return .secondary }
        switch item.state {
        case .failed: return .red
        case .changed: return .blue
        default: return .secondary
        }
    }
}

private struct AddMonitorForm: View {
    let store: MonitorStore
    @Binding var isPresented: Bool

    @State private var kind: CheckKind = .appOrProcess
    @State private var name: String = ""
    @State private var target: String = ""
    @State private var keyword: String = ""
    @State private var intervalSeconds: Int = 60

    private let intervals = [15, 30, 60, 180, 300, 600]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker("类型", selection: $kind) {
                ForEach(CheckKind.allCases) { item in
                    Text(item.title).tag(item)
                }
            }
            .pickerStyle(.menu)

            TextField("显示名称（可选，留空默认同目标）", text: $name)
                .textFieldStyle(.roundedBorder)

            TextField(kind.targetPlaceholder, text: $target)
                .textFieldStyle(.roundedBorder)

            if kind == .webKeyword {
                TextField("期望网页包含的关键字（留空仅测连通性）", text: $keyword)
                    .textFieldStyle(.roundedBorder)
            }

            Picker("检查间隔", selection: $intervalSeconds) {
                ForEach(intervals, id: \.self) { sec in
                    Text(sec < 60 ? "\(sec) 秒" : "\(sec / 60) 分钟").tag(sec)
                }
            }
            .pickerStyle(.menu)

            HStack {
                Spacer()
                Button("取消") {
                    isPresented = false
                }
                Button("添加") {
                    store.add(
                        name: name,
                        kind: kind,
                        target: target,
                        keyword: keyword,
                        intervalSeconds: intervalSeconds
                    )
                    isPresented = false
                }
                .buttonStyle(.borderedProminent)
                .disabled(target.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(.top, 4)
        }
        .padding(14)
    }
}
