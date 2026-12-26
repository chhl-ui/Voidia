"""试用镜头库中的镜头"""

from zemax_control import ZemaxConnection
from zemax_control.library import ZemaxLibrary


def main():
    # 连接 Zemax
    conn = ZemaxConnection()
    conn.connect()
    print("已连接 Zemax")

    # 加载镜头库
    lib = ZemaxLibrary(r'C:\Users\Administrator\Desktop\zemax文件夹\镜头库zebase')

    # 选一个镜头试用（A_001.ZMX，已验证可加载）
    lens_name = 'A_001.ZMX'
    print(f"\n试用镜头: {lens_name}")

    system = lib.load_lens_by_name(lens_name)
    print(f"已加载: {system}")

    # 显示镜头数据
    lde = system.lde
    print(f"\n镜头面数: {lde.number_of_rows}")

    # 显示前几个表面的信息（ZOS 行号为 0 基）
    for i in range(0, min(5, lde.number_of_rows)):
        try:
            surf = lde.get_surface_at(i)
            print(f"  面 {i}: 曲率半径={surf['radius']}, 厚度={surf['thickness']}, 玻璃={surf['glass']}")
        except Exception as e:
            print(f"  面 {i}: 读取失败 - {e}")

    # 系统信息
    info = system.get_info()
    print("\n系统信息:")
    print(f"  系统ID: {info['system_id']}")
    print(f"  系统文件: {info['system_file']}")
    print(f"  系统名称: {info['system_name']}")
    print(f"  模式: {info['mode']}")
    print(f"  LDE行数: {info['lde_rows']}")

    # 关闭
    conn.disconnect()
    print("\n已关闭 Zemax")


if __name__ == '__main__':
    main()
