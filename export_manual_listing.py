"""Prepare local files for the ordinary Chrome file picker; never submit a listing."""
import argparse
import json
import os
import shutil
import tempfile
from pathlib import Path

from PIL import Image
from pymongo import MongoClient


def export(goods_id, run_id, destination):
    if not goods_id.isdecimal():
        raise ValueError("商品 ID 无效")
    with MongoClient(serverSelectionTimeoutMS=5000) as client:
        db = client.pdd_sales_trends
        query = {"goods_id": goods_id}
        if run_id:
            query["run_id"] = run_id
        p = db.goods_snapshots.find_one(query, sort=[("crawl_time", -1)])
        if not p:
            raise ValueError("找不到该批次商品")
        run = db.crawl_runs.find_one({"run_id": p.get("source_run_id") or p["run_id"]})
        root = Path(run["folder"]).resolve(strict=True)
    destination.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix=goods_id + "-", dir=destination))
    raw = p.get("raw_detail") or {}
    carousel = raw.get("queryGoodsDetail", {}).get("result", {}).get("goodsCarouselInfos", [])
    info = raw.get("queryGoodsPropertyInfo", {}).get("result") or {}
    skips = []

    def copy_img(rel, group, number):
        if not rel:
            return None
        try:
            fragment = Path(rel)
            if fragment.anchor or ".." in fragment.parts:
                raise ValueError("图片路径无效")
            src = root / fragment
            if not src.is_file():
                src = root.parent / fragment
            src = src.resolve(strict=True)
            if not src.is_relative_to(root.parent):
                raise ValueError("图片路径无效")
            with Image.open(src) as img:
                img.load()
                ext = {"JPEG": "jpg", "PNG": "png"}[img.format]
                w, h = img.size
                if group == "主图" and (min(w, h) <= 480 or (w != h and abs(w*4-h*3) > 4) or src.stat().st_size > 3*1024*1024):
                    raise ValueError("尺寸、比例或文件大小不符合主图要求")
            target = folder / group / f"{number:02d}.{ext}"
            target.parent.mkdir(exist_ok=True)
            shutil.copyfile(src, target)
            return str(target.relative_to(folder))
        except (OSError, ValueError, KeyError) as err:
            skips.append(f"{group} {number}: {err}")
            return None

    mains = list(dict.fromkeys([p.get("image_local_file")] + [i.get("url_localFile") for i in carousel if not i.get("videoUrl")]))
    main_files = []
    for n, path in enumerate(mains, 1):
        image = copy_img(path, "主图", n)
        if image:
            main_files.append(image)
        if len(main_files) == 10:
            break
    details = [copy_img(i.get("url_localFile"), "详情图", n) for n, i in enumerate(info.get("goodsPropertyInfos", []), 1) if not i.get("videoUrl")]
    skus = [dict(规格=s.get("specs"), 编码=s.get("sku_id"), 供应价=s.get("wholesale_price_yuan"), 图片=copy_img(s.get("thumb_local_file"), "规格图", n)) for n, s in enumerate(p.get("skus", []), 1)]
    (folder / "标题.txt").write_text(p.get("title") or "", encoding="utf-8-sig")
    (folder / "商品资料.json").write_text(json.dumps(dict(主图=main_files, 详情图=list(filter(None, details)), 属性=info.get("goodsPropertyTexts"), SKU=skus, 未导出=skips), ensure_ascii=False, indent=2), encoding="utf-8")
    if not main_files:
        raise ValueError(f"没有符合要求的主图，请查看 {folder}")
    return folder


if __name__ == "__main__":
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    print("MyShop " + os.environ.get("MYSHOP_BUILD_INFO", "v0.8.2/2026-11-25/12:27:55"), file=sys.stderr)
    parser = argparse.ArgumentParser()
    parser.add_argument("--goods_id", required=True)
    parser.add_argument("--run_id")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent / "output" / "手动铺货")
    args = parser.parse_args()
    print(export(args.goods_id, args.run_id, args.output).resolve())
