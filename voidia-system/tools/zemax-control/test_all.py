"""全功能测试"""

from zemax_control import ZemaxConnection
from zemax_control.library import ZemaxLibrary
from zemax_control.lde import LensDataEditor
from zemax_control.system import ZemaxSystem
from zemax_control.optimization import OptimizationManager
from zemax_control.analysis import AnalysisManager
from zemax_control.merit import MeritFunctionManager
from zemax_control.nce import NonSeqEditorManager
from zemax_control.tolerance import ToleranceManager
from zemax_control.batch_raytrace import BatchRayTraceManager
from zemax_control.mce import MultiConfigManager
from zemax_control.quick_adjust import QuickAdjustManager
from zemax_control.catalog import CatalogManager


def test_connection(conn):
    print("=== 连接模块 ===")
    print("已连接:", conn.is_connected())
    print("许可证:", conn.license_status)
    print("版本:", conn.version)
    return True


def test_system(conn):
    print("\n=== 系统模块 ===")
    system = conn.create_new_system("Sequential")
    print("系统ID:", system.system_id)
    print("系统信息:", system.get_info())
    print("LDE:", system.lde)
    print("Analyses:", system.analyses)
    print("MFE:", system.mfe)
    print("NCE:", system.nce)
    print("TDE:", system.tde)
    print("MCE:", system.mce)
    print("Tools:", system.tools)
    system.close()
    return True


def test_lde(system):
    print("\n=== LDE 模块 ===")
    lde = system.lde
    print("面数:", lde.number_of_rows)
    for i in range(1, min(5, lde.number_of_rows + 1)):
        try:
            surf = lde.get_surface_at(i)
            print(f"  面 {i}: 曲率半径={surf['radius']}, 厚度={surf['thickness']}, 玻璃={surf['glass']}")
        except Exception as e:
            print(f"  面 {i}: 读取失败 - {e}")
    # 修改表面
    lde.set_surface(2, radius=100.0, thickness=10.0, glass="BK7")
    print("修改后表面2:", lde.get_surface_at(2))
    # 添加表面
    lde.add_surface(1, surface_type="Standard", radius=50.0, thickness=5.0, glass="BK7")
    print("添加后总面数:", lde.number_of_rows)
    # 删除表面
    lde.delete_surface(1)
    print("删除后总面数:", lde.number_of_rows)
    return True


def test_variable(system):
    print("\n=== 变量设置模块 ===")
    lde = system.lde
    # 各参数类型变量化
    for r in (1, 2, 3):
        lde.set_variable(r, "radius", True)
    lde.set_variable(2, "thickness", True)
    lde.set_variable(1, "conic", True)
    lde.set_variable(2, "glass", True)          # -> MaterialSubstitute
    lde.set_variable(2, "semi_diameter", True)  # -> Automatic
    for r, p in [(1, "radius"), (2, "thickness"), (1, "conic"), (2, "glass"), (2, "semi_diameter")]:
        print(f"  面 {r} {p} solve = {lde.get_variable(r, p)}")
    # 取消 conic 变量
    lde.set_variable(1, "conic", False)
    print("  面 1 conic 取消后 =", lde.get_variable(1, "conic"))
    return True


def test_library(lib):
    print("\n=== 镜头库模块 ===")
    print("总镜头数:", len(lib.lenses))
    # 按分类筛选
    from collections import Counter
    c = Counter(l['category'] for l in lib.lenses)
    print("分类统计:", c.most_common(5))
    return True


def test_optimization(system):
    print("\n=== 优化模块 ===")
    opt = OptimizationManager(system)
    try:
        result = opt.quick_local_optimize()
        print("局部优化结果:", result)
    except Exception as e:
        print("局部优化失败:", e)
    return True


def test_analysis(system):
    print("\n=== 分析模块 ===")
    analysis = AnalysisManager(system)
    try:
        mtf = analysis.create_mtf()
        print("MTF:", mtf)
    except Exception as e:
        print("MTF 失败:", e)
    try:
        psf = analysis.create_psf()
        print("PSF:", psf)
    except Exception as e:
        print("PSF 失败:", e)
    try:
        ray_fan = analysis.create_ray_fan()
        print("光线扇形:", ray_fan)
    except Exception as e:
        print("光线扇形失败:", e)
    return True


def test_merit(system):
    print("\n=== 评价函数模块 ===")
    merit = MeritFunctionManager(system)
    editor = merit.get_editor()
    print("编辑器:", editor)
    try:
        editor.clear_all()
        print("已清空")
    except Exception as e:
        print("清空失败:", e)
    try:
        editor.auto_generate("dls")
        print("自动生成了评价函数")
    except Exception as e:
        print("自动生成失败:", e)
    return True


def test_nce(system):
    print("\n=== 非序列编辑器模块 ===")
    nce = NonSeqEditorManager(system)
    print("NCE:", nce)
    return True


def test_tolerance(system):
    print("\n=== 公差分析模块 ===")
    tol = ToleranceManager(system)
    print("公差分析:", tol)
    return True


def test_batch_raytrace(system):
    print("\n=== 批量光线追迹模块 ===")
    brt = BatchRayTraceManager(system)
    print("批量光线追迹:", brt)
    return True


def test_mce(system):
    print("\n=== 多配置编辑器模块 ===")
    mce = MultiConfigManager(system)
    print("多配置编辑器:", mce)
    return True


def test_quick_adjust(system):
    print("\n=== 快速调整模块 ===")
    qa = QuickAdjustManager(system)
    print("快速调整:", qa)
    return True


def test_catalog(system):
    print("\n=== 目录模块 ===")
    cat = CatalogManager(system)
    print("镜头目录工具:", cat.get_lens_catalog())
    return True


def main():
    conn = ZemaxConnection()
    conn.connect()
    print("已连接 Zemax")

    # 测试连接
    test_connection(conn)

    # 从镜头库加载一个镜头作为测试载体
    lib = ZemaxLibrary(r'D:\Program Files\ANSYS Inc\v261\Zemax OpticStudio\ZemaxData\Samples')
    test_library(lib)

    # 加载示例镜头
    lens_path = r'D:\Program Files\ANSYS Inc\v261\Zemax OpticStudio\ZemaxData\Samples\Design Applications\Lens Systems\1- Projection Lenses, Condensers and Projectors\1- Initial Camera Lens.ZMX'
    system = conn.load_system(lens_path)
    print("已加载镜头:", system.system_name)

    # 测试各模块
    test_lde(system)
    test_variable(system)
    test_merit(system)
    test_optimization(system)
    test_analysis(system)
    test_nce(system)
    test_tolerance(system)
    test_batch_raytrace(system)
    test_mce(system)
    test_quick_adjust(system)
    # 目录模块在关闭前测试
    test_catalog(system)
    system.close()

    conn.disconnect()
    print("\n已关闭 Zemax")


if __name__ == '__main__':
    main()
