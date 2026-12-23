import Accelerate
import AppKit
import CoreMedia
import Foundation
import ScreenCaptureKit

struct AudioPayload: Encodable {
    let sub: Float
    let kick: Float
    let mid: Float
    let snare: Float
    let air: Float
    let energy: Float
    // Compatibility aliases
    let rms: Float
    let bass: Float
    let treble: Float
    let transient: Float
    let source: String
}

final class AudioTapOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue = DispatchQueue(label: "atmos.audiotap.queue")
    private var stream: SCStream?
    private var isRestarting = false

    // 2048-point FFT @ 48 kHz => ~23.4 Hz per bin (matches WebAudio fftSize = 2048)
    private let fftSize = 2048
    private let log2n: vDSP_Length = 11
    private let fftSetup: FFTSetup?
    private var window: [Float]
    private var ringBuffer: [Float]
    private var writeIndex = 0
    private var samplesSinceEmit = 0
    private let hopSize = 768 // ~62.5 updates/sec at 48 kHz

    private var prevKickBand: Float = 0
    private var prevSnareBand: Float = 0
    private var sampleRate: Float = 48000

    override init() {
        self.fftSetup = vDSP_create_fftsetup(11, FFTRadix(kFFTRadix2))
        self.window = [Float](repeating: 0, count: 2048)
        self.ringBuffer = [Float](repeating: 0, count: 2048)
        super.init()
        vDSP_hann_window(&self.window, vDSP_Length(self.fftSize), Int32(vDSP_HANN_NORM))
    }

    deinit {
        if let setup = fftSetup {
            vDSP_destroy_fftsetup(setup)
        }
    }

    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else {
            throw NSError(
                domain: "AtmosAudioTap",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "No display found for ScreenCaptureKit"]
            )
        }

        let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])

        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48000
        config.channelCount = 2
        // Minimal dummy video dimensions required by SCStream on older macOS builds
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 15)

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        self.stream = stream

        try await stream.startCapture()
    }

    func restart(delaySeconds: Double = 1.5) {
        if isRestarting { return }
        isRestarting = true

        Task {
            if let existing = self.stream {
                try? await existing.stopCapture()
                self.stream = nil
            }

            try? await Task.sleep(nanoseconds: UInt64(delaySeconds * 1_000_000_000))

            for attempt in 1...5 {
                do {
                    try await self.start()
                    fputs("ScreenCaptureKit restarted successfully\n", stderr)
                    self.isRestarting = false
                    return
                } catch {
                    fputs("Restart attempt \(attempt) failed: \(error.localizedDescription)\n", stderr)
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
            }
            self.isRestarting = false
        }
    }

    // Automatically recover if macOS stops the stream (sleep, display change, etc.)
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fputs("SCStream stopped with error: \(error.localizedDescription). Restarting...\n", stderr)
        restart(delaySeconds: 1.5)
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of outputType: SCStreamOutputType
    ) {
        guard outputType == .audio else { return }
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) else {
            return
        }

        let asbd = asbdPtr.pointee
        if asbd.mSampleRate > 0 {
            sampleRate = Float(asbd.mSampleRate)
        }

        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0

        let ablByteSize = MemoryLayout<AudioBufferList>.size + max(0, channels - 1) * MemoryLayout<AudioBuffer>.size
        let rawPtr = UnsafeMutableRawPointer.allocate(
            byteCount: ablByteSize,
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { rawPtr.deallocate() }
        let audioBufferListPtr = rawPtr.bindMemory(to: AudioBufferList.self, capacity: 1)

        var blockBuffer: CMBlockBuffer?
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: audioBufferListPtr,
            bufferListSize: ablByteSize,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )
        guard status == noErr else { return }

        let abl = UnsafeMutableAudioBufferListPointer(audioBufferListPtr)
        guard let firstBuf = abl.first, let firstData = firstBuf.mData else { return }

        if isFloat {
            if isNonInterleaved {
                let frameCount = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
                let ch0 = firstData.bindMemory(to: Float.self, capacity: frameCount)
                if abl.count > 1, let secondData = abl[1].mData {
                    let ch1 = secondData.bindMemory(to: Float.self, capacity: frameCount)
                    for i in 0..<frameCount {
                        pushMonoSample((ch0[i] + ch1[i]) * 0.5)
                    }
                } else {
                    for i in 0..<frameCount {
                        pushMonoSample(ch0[i])
                    }
                }
            } else {
                let totalSamples = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
                let frameCount = totalSamples / channels
                let interleaved = firstData.bindMemory(to: Float.self, capacity: totalSamples)
                for f in 0..<frameCount {
                    var sum: Float = 0
                    let base = f * channels
                    for c in 0..<channels {
                        sum += interleaved[base + c]
                    }
                    pushMonoSample(sum / Float(channels))
                }
            }
        } else {
            // Fallback for 16-bit signed integer PCM
            let totalSamples = Int(firstBuf.mDataByteSize) / MemoryLayout<Int16>.size
            let step = isNonInterleaved ? 1 : channels
            let frameCount = totalSamples / step
            let pcm16 = firstData.bindMemory(to: Int16.self, capacity: totalSamples)
            for f in 0..<frameCount {
                pushMonoSample(Float(pcm16[f * step]) / 32768.0)
            }
        }
    }

    private func pushMonoSample(_ s: Float) {
        ringBuffer[writeIndex] = s
        writeIndex = (writeIndex + 1) % fftSize
        samplesSinceEmit += 1

        if samplesSinceEmit >= hopSize {
            samplesSinceEmit = 0
            analyzeAndEmit()
        }
    }

    private func clamp01(_ v: Float) -> Float {
        if !v.isFinite { return 0 }
        return min(1, max(0, v))
    }

    private func analyzeAndEmit() {
        guard let setup = fftSetup else { return }

        var frame = [Float](repeating: 0, count: fftSize)
        for i in 0..<fftSize {
            frame[i] = ringBuffer[(writeIndex + i) % fftSize]
        }

        // Check true time-domain RMS first so pure silence stays cleanly at 0
        var meanSq: Float = 0
        vDSP_measqv(frame, 1, &meanSq, vDSP_Length(fftSize))
        let timeRms = sqrt(max(0, meanSq))

        if timeRms < 0.00035 {
            prevKickBand *= 0.5
            prevSnareBand *= 0.5
            emitPayload(
                AudioPayload(
                    sub: 0, kick: 0, mid: 0, snare: 0, air: 0, energy: 0,
                    rms: 0, bass: 0, treble: 0, transient: 0,
                    source: "screencapturekit"
                )
            )
            return
        }

        vDSP_vmul(frame, 1, window, 1, &frame, 1, vDSP_Length(fftSize))

        let halfN = fftSize / 2
        var realp = [Float](repeating: 0, count: halfN)
        var imagp = [Float](repeating: 0, count: halfN)
        var mags = [Float](repeating: 0, count: halfN)

        realp.withUnsafeMutableBufferPointer { rBuf in
            imagp.withUnsafeMutableBufferPointer { iBuf in
                var split = DSPSplitComplex(realp: rBuf.baseAddress!, imagp: iBuf.baseAddress!)
                frame.withUnsafeBytes { rawBytes in
                    let complexPtr = rawBytes.bindMemory(to: DSPComplex.self)
                    vDSP_ctoz(complexPtr.baseAddress!, 2, &split, 1, vDSP_Length(halfN))
                }
                vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(FFT_FORWARD))
                vDSP_zvmags(&split, 1, &mags, 1, vDSP_Length(halfN))
            }
        }

        let binHz = (sampleRate * 0.5) / Float(halfN)
        let normFactor = 1.0 / Float(fftSize)

        // Convert power spectrum bins to a WebAudio-like 0..1 dB scale (-85 dB .. -18 dB)
        func bandLevel(minHz: Float, maxHz: Float) -> Float {
            let start = max(1, Int(floor(minHz / binHz)))
            let end = min(halfN, Int(ceil(maxHz / binHz)))
            if end <= start { return 0 }

            var sum: Float = 0
            for i in start..<end {
                let amp = sqrt(max(0, mags[i])) * normFactor
                let db = 20.0 * log10(max(amp, 1e-7))
                let scaled = (db + 82.0) / 62.0
                sum += min(1, max(0, scaled))
            }
            return sum / Float(end - start)
        }

        let subVal = clamp01(pow(bandLevel(minHz: 24, maxHz: 75), 1.15) * 1.15)
        let kickBand = clamp01(pow(bandLevel(minHz: 65, maxHz: 165), 1.1) * 1.2)
        let midVal = clamp01(bandLevel(minHz: 200, maxHz: 1400) * 1.15)
        let snareBand = clamp01(bandLevel(minHz: 1400, maxHz: 4800) * 1.35)
        let airVal = clamp01(bandLevel(minHz: 5000, maxHz: 14000) * 1.5)

        let kickDelta = max(0, kickBand - prevKickBand)
        let snareDelta = max(0, snareBand - prevSnareBand)
        prevKickBand = prevKickBand * 0.62 + kickBand * 0.38
        prevSnareBand = prevSnareBand * 0.58 + snareBand * 0.42

        let kickVal = clamp01(kickBand * 0.65 + kickDelta * 2.6)
        let snareVal = clamp01(snareBand * 0.5 + snareDelta * 3.0)
        let energyVal = clamp01(
            subVal * 0.34 + kickVal * 0.28 + midVal * 0.22 + snareVal * 0.1 + airVal * 0.06
        )

        emitPayload(
            AudioPayload(
                sub: subVal,
                kick: kickVal,
                mid: midVal,
                snare: snareVal,
                air: airVal,
                energy: energyVal,
                rms: energyVal,
                bass: max(subVal, kickVal),
                treble: airVal,
                transient: max(kickDelta * 3.0, snareDelta * 3.2),
                source: "screencapturekit"
            )
        )
    }

    private func emitPayload(_ payload: AudioPayload) {
        guard let encoded = try? JSONEncoder().encode(payload),
              var line = String(data: encoded, encoding: .utf8) else {
            return
        }
        line.append("\n")
        if let data = line.data(using: .utf8) {
            FileHandle.standardOutput.write(data)
        }
    }
}

// Prevent the helper binary from ever appearing in the Dock or app switcher
NSApplication.shared.setActivationPolicy(.prohibited)

let tap = AudioTapOutput()

// Restart ScreenCaptureKit when the Mac or display wakes from sleep
let wsCenter = NSWorkspace.shared.notificationCenter
wsCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in
    fputs("System woke from sleep. Restarting audio tap...\n", stderr)
    tap.restart(delaySeconds: 1.5)
}
wsCenter.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { _ in
    fputs("Screen woke up. Restarting audio tap...\n", stderr)
    tap.restart(delaySeconds: 1.5)
}

signal(SIGINT) { _ in _exit(0) }
signal(SIGTERM) { _ in _exit(0) }

Task {
    do {
        try await tap.start()
    } catch {
        fputs("ScreenCaptureKit start failed: \(error.localizedDescription)\n", stderr)
        _exit(1)
    }
}

RunLoop.main.run()