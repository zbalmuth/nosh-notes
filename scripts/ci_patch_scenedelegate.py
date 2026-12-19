#!/usr/bin/env python3
"""
Makes the generated SceneDelegate use MyViewController.

Apps built with the iOS 27 SDK must use the UIScene lifecycle, or UIKit kills
them at launch. Capacitor's iOS template (8.5+) does that with a SceneDelegate
that builds a plain CAPBridgeViewController in code, which bypasses the
storyboard patch, so MyViewController (no rubber-band bounce) would be lost.
"""
import sys

PATH = "ios/App/App/SceneDelegate.swift"

try:
    with open(PATH, "r") as f:
        content = f.read()
except FileNotFoundError:
    sys.exit(f"{PATH} not found: the iOS template no longer adopts UIScene, "
             "and an app built with the iOS 27 SDK would crash at launch.")

if "MyViewController()" in content:
    print("SceneDelegate already patched — skipping.")
    sys.exit(0)

if content.count("CAPBridgeViewController()") != 1:
    sys.exit(f"Expected exactly one CAPBridgeViewController() in {PATH}; "
             "the template changed, so check this patch.")

content = content.replace("CAPBridgeViewController()", "MyViewController()")

with open(PATH, "w") as f:
    f.write(content)

print("Patched SceneDelegate to use MyViewController")
