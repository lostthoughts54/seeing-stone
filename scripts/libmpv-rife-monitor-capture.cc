// Captures the timing and hashes of a video crop on the test monitor.
// No desktop pixels are saved.
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <thread>

using namespace winrt;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;
using SurfaceInterop = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;

int main(int argc, char **argv) {
    if (argc != 4) {
        std::fprintf(stderr, "Usage: monitor-capture <display-center-x> <display-center-y> <seconds>\n");
        return 2;
    }
    try {
        init_apartment();
        const POINT point{std::atoi(argv[1]), std::atoi(argv[2])};
        const HMONITOR monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONULL);
        if (!monitor) return 2;
        auto interop = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        check_hresult(interop->CreateForMonitor(monitor, guid_of<IGraphicsCaptureItem>(), put_abi(item)));
        com_ptr<ID3D11Device> device;
        com_ptr<ID3D11DeviceContext> context;
        check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
        com_ptr<::IInspectable> inspectable;
        check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(), inspectable.put()));
        auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(inspectable.as<IDirect3DDevice>(),
            DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, item.Size());
        auto session = pool.CreateCaptureSession(item);
        session.IsCursorCaptureEnabled(false);

        const auto size = item.Size();
        // The fixture's checkerboard and moving objects occupy this region.
        // Keep readback small enough to avoid loading the pipeline under test.
        const UINT width = std::min(384, size.Width / 4);
        const UINT height = std::min(216, size.Height / 4);
        const UINT left = size.Width * 2 / 3 - width / 2;
        const UINT top = size.Height * 2 / 3 - height / 2;
        const D3D11_BOX crop{left, top, 0, left + width, top + height, 1};
        D3D11_TEXTURE2D_DESC description{};
        description.Width = width;
        description.Height = height;
        description.MipLevels = description.ArraySize = description.SampleDesc.Count = 1;
        description.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        description.Usage = D3D11_USAGE_STAGING;
        description.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        com_ptr<ID3D11Texture2D> staging;
        check_hresult(device->CreateTexture2D(&description, nullptr, staging.put()));
        std::atomic<bool> failed{false};
        std::atomic<bool> stopping{false};
        std::mutex frameMutex;
        std::puts("qpcMs,hash");
        auto arrived = pool.FrameArrived(auto_revoke, [&](const Direct3D11CaptureFramePool& sender, const auto&) {
            std::lock_guard lock(frameMutex);
            if (stopping) return;
            try {
                const auto frame = sender.TryGetNextFrame();
                if (!frame) return;
                const auto frameSize = frame.ContentSize();
                if (frameSize.Width != size.Width || frameSize.Height != size.Height) {
                    failed = true;
                    return;
                }
                com_ptr<ID3D11Texture2D> surface;
                check_hresult(frame.Surface().as<SurfaceInterop>()->GetInterface(IID_PPV_ARGS(surface.put())));
                context->CopySubresourceRegion(staging.get(), 0, 0, 0, 0, surface.get(), 0, &crop);
                D3D11_MAPPED_SUBRESOURCE mapping{};
                check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapping));
                uint64_t hash = 14695981039346656037ull;
                for (UINT y = 0; y < height; y += 6) {
                    const auto row = reinterpret_cast<const uint32_t *>(
                        static_cast<const uint8_t *>(mapping.pData) + y * mapping.RowPitch);
                    for (UINT x = 0; x < width; x += 6) hash = (hash ^ row[x]) * 1099511628211ull;
                }
                context->Unmap(staging.get(), 0);
                std::printf("%.6f,%016llx\n", frame.SystemRelativeTime().count() / 10000.0,
                            static_cast<unsigned long long>(hash));
            } catch (const hresult_error& error) {
                std::fwprintf(stderr, L"Frame capture failed: %ls\n", error.message().c_str());
                failed = true;
            }
        });
        session.StartCapture();
        std::this_thread::sleep_for(std::chrono::seconds(std::atoi(argv[3])));
        stopping = true;
        arrived.revoke();
        { std::lock_guard lock(frameMutex); }
        session.Close();
        pool.Close();
        return failed ? 1 : 0;
    } catch (const hresult_error& error) {
        std::fwprintf(stderr, L"Monitor capture failed: %ls\n", error.message().c_str());
        return 1;
    }
}
