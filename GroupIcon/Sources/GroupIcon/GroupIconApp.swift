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
                .frame(width: 372)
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
                Text("群头像生成")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                NSApplication.shared.activate(ignoringOtherApps: true)
                showAISettings.toggle()
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: showAISettings ? "chevron.left" : "sparkles")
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
        VStack(alignment: .leading, spacing: 12) {
            // 1. Group Name Input
            VStack(alignment: .leading, spacing: 4) {
                Text("群聊名称")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                TextField(
                    "输入群名，如：【紧急】Q4大促专项沟通群",
                    text: Binding(
                        get: { vm.groupName },
                        set: { vm.updateGroupName($0) }
                    )
                )
                .textFieldStyle(.roundedBorder)
            }

            // 2. Live Preview (128px draggable + 40px chat list simulations)
            previewSection

            // 3. Quick Customization (Core text override + Emoji)
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("图标大字（用 / 可手动分行）")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    TextField("自动提炼：\(vm.extractedPlaceholder)", text: $vm.customDisplayText)
                        .textFieldStyle(.roundedBorder)
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 4) {
                        Text("角标")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        Toggle("", isOn: $vm.showEmoji)
                            .labelsHidden()
                            .controlSize(.mini)
                    }
                    TextField(
                        "💬",
                        text: Binding(
                            get: { vm.badgeEmoji },
                            set: { vm.updateEmoji($0) }
                        )
                    )
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 58)
                    .disabled(!vm.showEmoji)
                }
            }

            // 4. Palette & AI Background Row
            paletteAndAISection

            // 5. Shape Picker
            Picker("形状", selection: $vm.shape) {
                ForEach(IconShape.allCases) { item in
                    Text(item.title).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .controlSize(.small)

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
        return HStack(spacing: 16) {
            VStack(spacing: 4) {
                Image(nsImage: rendered)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 116, height: 116)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                    .shadow(color: .black.opacity(0.14), radius: 6, y: 2)
                    .onDrag {
                        vm.makeDragItemProvider()
                    }
                Text("按住可直接拖入微信/飞书/桌面")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
            }

            VStack(alignment: .leading, spacing: 10) {
                Text("会话列表实际效果")
                    .font(.caption2)
                    .foregroundStyle(.secondary)

                HStack(spacing: 8) {
                    Image(nsImage: rendered)
                        .resizable()
                        .frame(width: 38, height: 38)
                        .clipShape(RoundedRectangle(cornerRadius: 6))

                    VStack(alignment: .leading, spacing: 2) {
                        Text(vm.groupName.isEmpty ? "示例项目沟通群" : vm.groupName)
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                        Text("[文件] 刚刚更新了群头像")
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                    }
                }

                HStack(spacing: 8) {
                    Image(nsImage: rendered)
                        .resizable()
                        .frame(width: 36, height: 36)
                        .clipShape(Circle())
                    Text("圆形裁剪预览 (飞书/钉钉)")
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

    private var paletteAndAISection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                HStack(spacing: 7) {
                    ForEach(ColorPalette.presets) { item in
                        Circle()
                            .fill(
                                LinearGradient(
                                    colors: [hexColor(item.startHex), hexColor(item.endHex)],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                )
                            )
                            .frame(width: 20, height: 20)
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

                Spacer()

                Button {
                    if vm.aiSettings.activeKey.isEmpty {
                        showAISettings = true
                    } else {
                        Task { _ = await vm.generateAIBackground() }
                    }
                } label: {
                    HStack(spacing: 4) {
                        if vm.isGeneratingAI {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "wand.and.stars")
                        }
                        Text(vm.isGeneratingAI ? "生成中" : "AI 底图")
                    }
                    .font(.caption)
                }
                .controlSize(.small)
                .buttonStyle(.bordered)
                .disabled(vm.isGeneratingAI)
            }

            if vm.backgroundImage != nil {
                HStack(spacing: 8) {
                    Text("文字衬底暗度")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Slider(value: $vm.overlayOpacity, in: 0.05...0.75)
                        .controlSize(.mini)
                    Button("清除底图") {
                        vm.clearAIBackground()
                    }
                    .font(.caption2)
                    .buttonStyle(.borderless)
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
            .controlSize(.regular)

            Button {
                vm.savePNGViaDialog()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "square.and.arrow.down")
                    Text("保存 PNG")
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.regular)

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
