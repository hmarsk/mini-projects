import AppKit
import GroupIconCore
import SwiftUI

@main
struct GroupIconApp: App {
    @StateObject private var vm = IconViewModel()

    init() {
        NSApplication.shared.setActivationPolicy(.accessory)
    }

    var body: some Scene {
        MenuBarExtra {
            MainContentView(vm: vm)
                .frame(width: 380)
        } label: {
            Image(systemName: "person.2.crop.square.stack.fill")
        }
        .menuBarExtraStyle(.window)
    }
}

private struct MainContentView: View {
    @ObservedObject var vm: IconViewModel
    @State private var showAISettings = false

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if showAISettings {
                AISettingsPanel(vm: vm, isPresented: $showAISettings)
            } else {
                editorBody
                Divider()
                footerActions
            }
        }
    }

    private var headerBar: some View {
        HStack {
            HStack(spacing: 6) {
                Image(systemName: "person.2.crop.square.stack.fill")
                    .foregroundStyle(.tint)
                Text("GroupIcon")
                    .font(.headline)
                Text("纯图形 / AI 群图标")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                NSApplication.shared.activate(ignoringOtherApps: true)
                showAISettings.toggle()
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: showAISettings ? "chevron.left" : "gearshape")
                    Text(showAISettings ? "返回" : "AI 配置")
                }
                .font(.caption)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private var editorBody: some View {
        VStack(alignment: .leading, spacing: 11) {
            // 1. Group Name Input
            TextField(
                "输入群聊名称，自动匹配图形与配色...",
                text: Binding(
                    get: { vm.groupName },
                    set: { vm.updateGroupName($0) }
                )
            )
            .textFieldStyle(.roundedBorder)

            // 2. Live Preview (116px draggable + 38px chat list simulations)
            previewSection

            // 3. Local Style & Symbol Picker (when not using AI image, or switch back anytime)
            localStyleAndSymbolSection

            // 4. Palette & AI Generation Row
            paletteAndAISection

            // 5. Optional Text Toggle & Shape
            optionalTextAndShapeSection

            if let err = vm.errorMessage {
                Text(err)
                    .font(.caption2)
                    .foregroundStyle(.red)
                    .lineLimit(2)
            }
        }
        .padding(14)
        .onAppear {
            NSApplication.shared.activate(ignoringOtherApps: true)
        }
    }

    private var previewSection: some View {
        let rendered = vm.previewImage
        return HStack(spacing: 14) {
            VStack(spacing: 4) {
                Image(nsImage: rendered)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 112, height: 112)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                    .shadow(color: .black.opacity(0.15), radius: 6, y: 2)
                    .onDrag {
                        vm.makeDragItemProvider()
                    }
                Text("按住可直接拖入微信/飞书/桌面")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
            }

            VStack(alignment: .leading, spacing: 9) {
                Text("会话列表实际效果")
                    .font(.caption2)
                    .foregroundStyle(.secondary)

                HStack(spacing: 8) {
                    Image(nsImage: rendered)
                        .resizable()
                        .frame(width: 38, height: 38)
                        .clipShape(RoundedRectangle(cornerRadius: 7))

                    VStack(alignment: .leading, spacing: 2) {
                        Text(vm.groupName.isEmpty ? "示例项目群" : vm.groupName)
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                        Text("刚刚换上了新群头像")
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                    }
                }

                HStack(spacing: 8) {
                    Image(nsImage: rendered)
                        .resizable()
                        .frame(width: 36, height: 36)
                        .clipShape(Circle())
                    Text("圆形裁剪预览")
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.65))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private var localStyleAndSymbolSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Picker("本地质感", selection: $vm.localStyle) {
                    ForEach(LocalVisualStyle.allCases) { s in
                        Text(s.title).tag(s)
                    }
                }
                .pickerStyle(.segmented)
                .controlSize(.small)

                if vm.backgroundImage != nil {
                    Button("恢复矢量图标") {
                        vm.clearAIBackground()
                    }
                    .font(.caption2)
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }
            }

            // 12 Curated SF Symbols quick selector
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 6), spacing: 6) {
                ForEach(SymbolPreset.common) { item in
                    let isSelected = (vm.backgroundImage == nil && vm.symbolName == item.symbol)
                    Button {
                        vm.selectSymbol(item.symbol)
                    } label: {
                        Image(systemName: item.symbol)
                            .font(.system(size: 13, weight: .semibold))
                            .frame(maxWidth: .infinity)
                            .frame(height: 26)
                            .background(
                                RoundedRectangle(cornerRadius: 6)
                                    .fill(isSelected ? Color.accentColor.opacity(0.20) : Color.secondary.opacity(0.10))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6)
                                    .strokeBorder(isSelected ? Color.accentColor : Color.clear, lineWidth: 1.2)
                            )
                    }
                    .buttonStyle(.plain)
                    .help(item.label)
                }
            }
        }
    }

    private var paletteAndAISection: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                ForEach(ColorPalette.presets) { item in
                    Circle()
                        .fill(
                            LinearGradient(
                                colors: [hexColor(item.startHex), hexColor(item.endHex)],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .frame(width: 18, height: 18)
                        .overlay(
                            Circle()
                                .strokeBorder(
                                    Color.primary.opacity(vm.backgroundImage == nil && vm.palette == item ? 0.9 : 0.0),
                                    lineWidth: 2
                                )
                        )
                        .onTapGesture {
                            vm.selectPalette(item)
                        }
                        .help(item.name)
                }
            }

            Spacer(minLength: 4)

            Picker("", selection: $vm.aiSettings.iconStyle) {
                ForEach(AIIconStyle.allCases) { st in
                    Text(st.title).tag(st)
                }
            }
            .labelsHidden()
            .controlSize(.small)
            .frame(width: 82)

            Button {
                if vm.aiSettings.activeKey.isEmpty {
                    showAISettings = true
                } else {
                    Task { _ = await vm.generateAIBackground() }
                }
            } label: {
                HStack(spacing: 3) {
                    if vm.isGeneratingAI {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "sparkles")
                    }
                    Text(vm.isGeneratingAI ? "生成中" : "AI 生成")
                }
                .font(.caption)
            }
            .controlSize(.small)
            .buttonStyle(.bordered)
            .disabled(vm.isGeneratingAI)
        }
    }

    private var optionalTextAndShapeSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Toggle("显示文字标签", isOn: $vm.showText)
                    .font(.caption)
                    .toggleStyle(.switch)
                    .controlSize(.mini)

                Spacer()

                Picker("", selection: $vm.shape) {
                    Text("满幅方形").tag(IconShape.fullSquare)
                    Text("圆角透明").tag(IconShape.rounded)
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .controlSize(.mini)
                .frame(width: 136)
            }

            if vm.showText {
                HStack(spacing: 8) {
                    TextField("可选文字（默认提炼：\(vm.extractedPlaceholder)）", text: $vm.customDisplayText)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)

                    if vm.backgroundImage != nil {
                        Slider(value: $vm.overlayOpacity, in: 0.0...0.70)
                            .controlSize(.mini)
                            .frame(width: 80)
                            .help("文字衬底暗度")
                    }
                }
            }
        }
    }

    private var footerActions: some View {
        HStack(spacing: 8) {
            Button {
                vm.copyToPasteboard()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: vm.copiedFeedback ? "checkmark" : "doc.on.doc")
                    Text(vm.copiedFeedback ? "已复制图片" : "复制图片")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)

            Button {
                vm.savePNGViaDialog()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "square.and.arrow.down")
                    Text("保存 PNG")
                }
            }
            .buttonStyle(.bordered)

            Button {
                NSApplication.shared.terminate(nil)
            } label: {
                Image(systemName: "power")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.borderless)
            .help("退出 GroupIcon")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func hexColor(_ hex: UInt32) -> Color {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        return Color(red: r, green: g, blue: b)
    }
}

private struct AISettingsPanel: View {
    @ObservedObject var vm: IconViewModel
    @Binding var isPresented: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker("接口协议", selection: $vm.aiSettings.provider) {
                ForEach(AIProvider.allCases) { p in
                    Text(p.title).tag(p)
                }
            }
            .pickerStyle(.segmented)

            if vm.aiSettings.provider == .openAICompatible {
                Group {
                    Text("支持 OpenAI、硅基流动 (FLUX)、智谱及各类 OneAPI 中转")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    TextField("Base URL（如 https://api.openai.com/v1）", text: $vm.aiSettings.openAIBaseURL)
                        .textFieldStyle(.roundedBorder)
                    SecureField("API Key (sk-...)", text: $vm.aiSettings.openAIKey)
                        .textFieldStyle(.roundedBorder)
                    TextField("模型名（如 gpt-image-1 或 black-forest-labs/FLUX.1-schnell）", text: $vm.aiSettings.openAIModel)
                        .textFieldStyle(.roundedBorder)
                }
            } else {
                Group {
                    Text("支持 Gemini 原生生图模型或 Imagen 3 模型")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    TextField("Base URL（默认官方地址）", text: $vm.aiSettings.geminiBaseURL)
                        .textFieldStyle(.roundedBorder)
                    SecureField("Gemini API Key (AIza...)", text: $vm.aiSettings.geminiKey)
                        .textFieldStyle(.roundedBorder)
                    TextField("模型名（如 gemini-2.0-flash-preview-image-generation）", text: $vm.aiSettings.geminiModel)
                        .textFieldStyle(.roundedBorder)
                }
            }

            HStack {
                Spacer()
                Button("保存并返回") {
                    vm.saveAISettings()
                    vm.errorMessage = nil
                    isPresented = false
                }
                .buttonStyle(.borderedProminent)
            }
            .padding(.top, 4)
        }
        .padding(14)
    }
}
