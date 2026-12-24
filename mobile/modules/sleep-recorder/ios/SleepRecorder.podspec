Pod::Spec.new do |s|
  s.name           = 'SleepRecorder'
  s.version        = '1.0.0'
  s.summary        = 'Records a night of sleep and notes the sounds in it, on the phone, for LifeLog.'
  s.description    = s.summary
  s.license        = 'MIT'
  s.author         = 'LifeLog'
  s.homepage       = 'https://github.com/stingwing/LifeLog'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'CryptoKit', 'Network', 'SoundAnalysis', 'UIKit'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
