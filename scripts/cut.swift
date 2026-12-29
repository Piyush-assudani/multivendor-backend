// Lifts the thing out of a photo the way the iPhone does it. Only on a Mac: swift cut.swift <out folder> <photo> ...
import CoreImage
import Foundation
import Vision

let out = URL(fileURLWithPath: CommandLine.arguments[1]), context = CIContext()
for path in CommandLine.arguments.dropFirst(2) {
  autoreleasepool {
    let from = URL(fileURLWithPath: path), handler = VNImageRequestHandler(url: from), ask = VNGenerateForegroundInstanceMaskRequest()
    do {
      try handler.perform([ask]); guard let seen = ask.results?.first else { print("nothing found in \(from.lastPathComponent)"); return }
      let picture = CIImage(cvPixelBuffer: try seen.generateMaskedImage(ofInstances: seen.allInstances, from: handler, croppedToInstancesExtent: false))
      try context.writePNGRepresentation(of: picture, to: out.appendingPathComponent(from.deletingPathExtension().lastPathComponent + ".png"), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
    } catch { print("\(from.lastPathComponent): \(error.localizedDescription)") }
  }
}
